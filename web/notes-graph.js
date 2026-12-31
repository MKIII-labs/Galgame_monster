'use strict';
/* ============================================================
   笔记关系图谱（主区全幅视图）
   ------------------------------------------------------------
   参照 Obsidian Graph view：主区域画布 + 筛选 / 搜索 / 分组 /
   显示 / 力参数 / 局部图 / 时间流逝 / 右键菜单 / 键盘导航 / 导出。
   数据由 /api/notes/graph（rich + text）提供；原有右栏小图谱保留为预览入口。
   ============================================================ */
(function () {
  const SETTINGS_KEY = 'gm.notes.graph.v2';
  const POS_KEY = 'gm.notes.graph.pos.v1';
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.prototype.slice.call((r || document).querySelectorAll(s));
  const esc = (v) => (typeof escapeHtml === 'function'
    ? escapeHtml(String(v == null ? '' : v))
    : String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const nowMs = () => Date.now();

  function genId() {
    return 'g' + Math.random().toString(36).slice(2, 9);
  }
  function defaultSettings() {
    return {
      mode: 'global',        // global | local
      localDepth: 2,
      tags: false,
      attachments: false,
      existingOnly: false,
      orphans: true,
      exclude: '',
      groups: [],
      arrows: true,
      fadeThreshold: 0.7,
      nodeSize: 1,
      linkThickness: 1,
      forces: { center: 1, repel: 1, link: 1, distance: 120 },
    };
  }
  function loadSettings() {
    const d = defaultSettings();
    try {
      const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return d;
      const out = Object.assign(d, raw);
      out.mode = raw.mode === 'local' ? 'local' : 'global';
      out.localDepth = clamp(Math.round(Number(raw.localDepth) || 2), 1, 5);
      out.tags = raw.tags === true;
      out.attachments = raw.attachments === true;
      out.existingOnly = raw.existingOnly === true;
      out.orphans = raw.orphans !== false;
      out.exclude = String(raw.exclude == null ? '' : raw.exclude);
      out.arrows = raw.arrows !== false;
      out.fadeThreshold = clamp(Number(raw.fadeThreshold) || 0, 0, 2);
      out.nodeSize = clamp(Number(raw.nodeSize) || 1, 0.5, 2);
      out.linkThickness = clamp(Number(raw.linkThickness) || 1, 0.5, 3);
      const f = raw.forces && typeof raw.forces === 'object' ? raw.forces : {};
      out.forces = {
        center: clamp(Number(f.center) || 0, 0, 2),
        repel: clamp(Number(f.repel) || 0, 0, 2),
        link: clamp(Number(f.link) || 0, 0, 2),
        distance: clamp(Number(f.distance) || 120, 40, 260),
      };
      out.groups = Array.isArray(raw.groups)
        ? raw.groups.filter((g) => g && typeof g === 'object').map((g) => ({
          id: String(g.id || genId()),
          query: String(g.query || ''),
          color: /^#[0-9a-f]{6}$/i.test(String(g.color || '')) ? String(g.color) : '#3560f5',
        }))
        : [];
      return out;
    } catch (e) {
      return d;
    }
  }
  function loadPositions() {
    try {
      const raw = JSON.parse(localStorage.getItem(POS_KEY) || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (e) {
      return {};
    }
  }

  const state = {
    ctx: null, root: null, dom: null, inited: false, active: false,
    settings: defaultSettings(), data: null, model: null, modelVisible: null,
    network: null, ds: null, loading: false, loadError: '', loadSeq: 0, renderSeq: 0,
    current: '', localCenter: '', query: '',
    posCache: {}, savePosTimer: 0, view: null, scale: 1, labelAlpha: 1, layoutReady: false,
    hoverId: '', hoverNodes: new Set(), hoverEdges: new Set(), pointer: { x: 0, y: 0 },
    tipRaf: 0, styleRaf: 0, zoomRaf: 0, resizeRaf: 0, settleTimer: 0,
    compiledGroups: [], compiledExclude: [],
    timelapse: { running: false, timer: 0, total: 0, done: 0, order: [], edges: [] },
    focusMode: false, panelOpen: false, ctxMenu: null, forceTimer: 0, excludeTimer: 0, searchTimer: 0,
    ro: null, visPromise: null,
  };

  // ---------- 通用颜色 / 主题 ----------
  function parseColor(c) {
    if (!c) return null;
    const s = String(c).trim();
    let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (m) {
      let h = m[1];
      if (h.length === 3) h = h.split('').map((x) => x + x).join('');
      const n = parseInt(h, 16);
      return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
    }
    m = /^rgba?\(([^)]+)\)$/i.exec(s);
    if (m) {
      const p = m[1].split(',').map((x) => parseFloat(x.trim()));
      if (p.length >= 3 && p.every((x) => Number.isFinite(x))) {
        return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
      }
    }
    return null;
  }
  function withAlpha(c, a) {
    const p = parseColor(c);
    if (!p) return c;
    const alpha = clamp(p.a * a, 0, 1);
    return 'rgba(' + Math.round(p.r) + ',' + Math.round(p.g) + ',' + Math.round(p.b) + ',' + alpha.toFixed(3) + ')';
  }
  function themeNow() {
    let th;
    if (typeof graphTheme === 'function') {
      th = Object.assign({}, graphTheme());
    } else {
      th = {
        dark: false, nodeBg: '#ffffff', nodeBorder: '#aab2bf', edge: '#8b8f99', font: '#16181d',
        labelBg: '#eef0f4', accent: '#3560f5', accentSoft: 'rgba(53,96,245,.16)', warn: '#8a5a00', warnSoft: 'rgba(138,90,0,.15)',
      };
    }
    const cs = getComputedStyle(document.documentElement);
    const v = (name, fb) => String(cs.getPropertyValue(name) || '').trim() || fb;
    th.ok = v('--ok', '#1f7a4d');
    th.danger = v('--danger', '#c4322f');
    th.warn = th.warn || v('--warn', '#8a5a00');
    th.edge = th.edge || (th.dark ? '#8f95a1' : '#8b8f99');
    th.font = th.font || (th.dark ? '#e8eaed' : '#16181d');
    return th;
  }
  function paletteColors() {
    const cs = getComputedStyle(document.documentElement);
    const v = (name, fb) => String(cs.getPropertyValue(name) || '').trim() || fb;
    return [
      v('--accent', '#3560f5'), v('--ok', '#1f7a4d'), v('--warn', '#8a5a00'), v('--danger', '#c4322f'),
      '#7c3aed', '#0891b2', '#be185d', '#4d7c0f',
    ].map((c) => {
      const p = parseColor(c);
      if (!p) return '#3560f5';
      const h = (n) => Math.round(n).toString(16).padStart(2, '0');
      return '#' + h(p.r) + h(p.g) + h(p.b);
    });
  }

  // ---------- 搜索语法 ----------
  function tokenizeQuery(q) {
    const out = [];
    let i = 0;
    const n = q.length;
    while (i < n) {
      const ch = q[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === '(' || ch === ')' || ch === '|') { out.push({ t: ch, quoted: false, op: true }); i++; continue; }
      if (ch === '-') { out.push({ t: '-', quoted: false, op: true }); i++; continue; }
      if (ch === '"') {
        let j = i + 1;
        let s = '';
        while (j < n && q[j] !== '"') { s += q[j]; j++; }
        i = j < n ? j + 1 : j;
        out.push({ t: s, quoted: true });
        continue;
      }
      let j = i;
      let s = '';
      while (j < n && !/\s/.test(q[j]) && q[j] !== '(' && q[j] !== ')' && q[j] !== '|' && q[j] !== '"') { s += q[j]; j++; }
      if (j < n && q[j] === '"' && /^[a-zA-Z_]+:$/.test(s)) {
        let k = j + 1;
        let v = '';
        while (k < n && q[k] !== '"') { v += q[k]; k++; }
        i = k < n ? k + 1 : k;
        // key:"带空格的值" 仍按字段语法解析，不能按 quoted 当普通词
        out.push({ t: s + v, quoted: false });
      } else if (s) {
        i = j;
        out.push({ t: s, quoted: false });
      } else {
        i++;
      }
    }
    return out;
  }
  function wildcardMatch(text, value) {
    const src = String(text || '').toLowerCase();
    const pat = String(value || '').toLowerCase();
    if (!pat) return true;
    if (!/[*?]/.test(pat)) return src.indexOf(pat) >= 0;
    let rx = '';
    for (let i = 0; i < pat.length; i++) {
      const ch = pat[i];
      if (ch === '*') rx += '.*';
      else if (ch === '?') rx += '.';
      else rx += /[.+^${}()|[\]\\]/.test(ch) ? '\\' + ch : ch;
    }
    try { return new RegExp(rx, 'i').test(src); } catch (e) { return src.indexOf(pat) >= 0; }
  }
  function compileQuery(q) {
    const toks = tokenizeQuery(String(q || '').trim());
    if (!toks.length) return null;
    let pos = 0;
    const peek = () => toks[pos];
    const isOp = (tk, v) => !!tk && !tk.quoted && tk.t === v;
    function parseOr() {
      const parts = [parseAnd()];
      while (peek() && (isOp(peek(), 'OR') || isOp(peek(), '|'))) {
        pos++;
        parts.push(parseAnd());
      }
      return parts.length === 1 ? parts[0] : { op: 'or', parts };
    }
    function parseAnd() {
      const parts = [];
      while (peek() && !isOp(peek(), ')') && !isOp(peek(), '|') && !isOp(peek(), 'OR')) {
        parts.push(parseUnary());
      }
      if (!parts.length) return { op: 'all' };
      return parts.length === 1 ? parts[0] : { op: 'and', parts };
    }
    function parseUnary() {
      if (isOp(peek(), '-')) { pos++; return { op: 'not', node: parseUnary() }; }
      return parseAtom();
    }
    function parseAtom() {
      const tk = toks[pos];
      if (!tk) return { op: 'all' };
      if (isOp(tk, '(')) {
        pos++;
        const e = parseOr();
        if (isOp(peek(), ')')) pos++;
        return e;
      }
      pos++;
      if (!tk.quoted) {
        const m = /^([a-zA-Z_]+):(.*)$/.exec(tk.t);
        if (m) {
          const key = m[1].toLowerCase();
          if (['file', 'path', 'tag', 'content', 'text'].includes(key)) {
            let val = m[2].trim();
            if (key === 'tag') val = val.replace(/^#+/, '');
            return { op: 'field', key, val };
          }
        }
      }
      return { op: 'term', val: tk.t };
    }
    const ast = parseOr();
    function evalAst(a, node) {
      if (!a) return true;
      if (a.op === 'all') return true;
      if (a.op === 'and') return a.parts.every((p) => evalAst(p, node));
      if (a.op === 'or') return a.parts.some((p) => evalAst(p, node));
      if (a.op === 'not') return !evalAst(a.node, node);
      if (a.op === 'term') return String(node.hay || '').indexOf(String(a.val || '').toLowerCase()) >= 0;
      if (a.op === 'field') {
        const val = String(a.val || '').toLowerCase();
        if (!val) return true;
        if (a.key === 'file') {
          const base = String(node.id || '').split('/').pop() || node.id;
          return wildcardMatch(node.label, val) || wildcardMatch(base, val);
        }
        if (a.key === 'path') return wildcardMatch(String(node.id || '') + ' ' + String(node.folder || ''), val);
        if (a.key === 'tag') {
          const tags = node.tags || [];
          return tags.some((t) => t === val || t.indexOf(val + '/') === 0);
        }
        if (a.key === 'content' || a.key === 'text') return wildcardMatch(node.text || '', val);
      }
      return true;
    }
    return (node) => {
      try { return evalAst(ast, node); } catch (e) { return true; }
    };
  }
  function compileGroups() {
    const out = [];
    for (const g of state.settings.groups || []) {
      const q = String(g.query || '').trim();
      if (!q) continue;
      const fn = compileQuery(q);
      if (fn) out.push({ id: g.id, color: g.color, match: fn });
    }
    return out;
  }
  function compileExcludes(text) {
    const rules = String(text || '').split(/\r?\n/).map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
    const out = [];
    for (const raw of rules) {
      const pat = raw.replace(/^\/+|\/+$/g, '');
      if (!pat) continue;
      if (!/[*?]/.test(pat)) {
        out.push({ plain: pat.toLowerCase() });
        continue;
      }
      let rx = '';
      for (let i = 0; i < pat.length; i++) {
        const ch = pat[i];
        if (ch === '*') {
          if (pat[i + 1] === '*') { rx += '.*'; i++; } else rx += '[^/]*';
        } else if (ch === '?') rx += '[^/]';
        else rx += /[.+^${}()|[\]\\]/.test(ch) ? '\\' + ch : ch;
      }
      try {
        const anchored = pat.indexOf('/') >= 0 ? '^' + rx + '(?:/.*)?$' : '(?:^|/)' + rx + '(?:$|/)';
        out.push({ re: new RegExp(anchored, 'i') });
      } catch (e) { /* 忽略非法规则 */ }
    }
    return out;
  }
  function matchesExclude(node, rules) {
    if (!rules || !rules.length) return false;
    const path = String(node.id || '').replace(/\\/g, '/');
    const low = path.toLowerCase();
    const folder = String(node.folder || '').toLowerCase().replace(/\\/g, '/');
    for (const r of rules) {
      if (r.re) { if (r.re.test(path)) return true; }
      else if (r.plain) {
        const p = r.plain;
        if (low === p || low.indexOf(p + '/') === 0 || low.indexOf('/' + p + '/') >= 0 || low.slice(-(p.length + 1)) === '/' + p) return true;
        if (folder === p || folder.indexOf(p + '/') === 0 || folder.indexOf('/' + p + '/') >= 0 || folder.split('/').includes(p)) return true;
      }
    }
    return false;
  }

  // ---------- 数据整理 ----------
  function normalizeData(raw) {
    const srcNodes = raw && Array.isArray(raw.nodes) ? raw.nodes : [];
    const nodes = srcNodes.map((n) => {
      const kind = n && n.kind ? String(n.kind) : (n && n.missing ? 'missing' : 'note');
      const out = {
        id: String(n && n.id != null ? n.id : ''),
        label: String(n && n.label != null ? n.label : (n && n.id != null ? n.id : '')),
        folder: String(n && n.folder ? n.folder : '/'),
        missing: !!(n && n.missing) || kind === 'missing',
        kind,
        tags: Array.isArray(n && n.tags) ? n.tags.map((t) => String(t).toLowerCase()) : [],
        created: Number(n && n.created) || 0,
        updated: Number(n && n.updated) || 0,
        text: String(n && n.text != null ? n.text : ''),
      };
      if (kind === 'tag' && !out.tags.length) out.tags = [out.label.replace(/^#+/, '').toLowerCase()];
      out.hay = (out.label + '\n' + out.id + '\n' + out.folder + '\n' + out.tags.map((t) => '#' + t).join(' ') + '\n' + out.text).toLowerCase();
      return out;
    }).filter((n) => n.id);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const edges = (raw && Array.isArray(raw.edges) ? raw.edges : []).map((e) => ({
      id: String(e && e.id != null ? e.id : ''),
      from: String(e && e.from != null ? e.from : ''),
      to: String(e && e.to != null ? e.to : ''),
      kind: e && e.kind ? String(e.kind) : 'link',
    })).filter((e) => e.id && byId.has(e.from) && byId.has(e.to));
    const adjacency = new Map();
    const linkAdj = new Map();
    const refs = new Map();
    const outCounts = new Map();
    const addAdj = (map, a, b) => {
      if (!map.has(a)) map.set(a, new Set());
      if (!map.has(b)) map.set(b, new Set());
      map.get(a).add(b);
      map.get(b).add(a);
    };
    for (const e of edges) {
      addAdj(adjacency, e.from, e.to);
      if (e.kind === 'link') {
        addAdj(linkAdj, e.from, e.to);
        refs.set(e.to, (refs.get(e.to) || 0) + 1);
        outCounts.set(e.from, (outCounts.get(e.from) || 0) + 1);
      }
    }
    return { nodes, edges, byId, adjacency, linkAdj, refs, outCounts };
  }
  function computeVisible() {
    const m = state.model;
    const s = state.settings;
    const totalNotes = m.nodes.filter((n) => n.kind === 'note').length;
    const totalLinks = m.edges.filter((e) => e.kind === 'link').length;
    if (!totalNotes) {
      return { nodes: [], edges: [], reason: 'no-notes', stats: { notes: 0, totalNotes, links: 0, totalLinks, tags: 0, attachments: 0, missing: 0 } };
    }
    const exclude = state.compiledExclude;
    const q = String(state.query || '').trim();
    const compiled = q ? compileQuery(q) : null;
    const localMode = s.mode === 'local';
    const centerId = localMode ? (state.localCenter || state.current || '') : '';
    const noteAllowed = (n) => {
      if (n.kind !== 'note') return false;
      if (matchesExclude(n, exclude)) return false;
      if (!localMode && !s.orphans) {
        const adj = m.linkAdj.get(n.id);
        if (!adj || !adj.size) return false;
      }
      if (compiled && !compiled(n)) return false;
      return true;
    };
    const cand = new Set();
    for (const n of m.nodes) {
      if (n.kind === 'note') {
        if (noteAllowed(n)) cand.add(n.id);
      } else if (n.kind === 'missing') {
        if (!s.existingOnly && (!compiled || compiled(n))) cand.add(n.id);
      } else if (n.kind === 'attachment') {
        if (s.attachments && !matchesExclude(n, exclude) && (!compiled || compiled(n))) cand.add(n.id);
      } else if (n.kind === 'tag') {
        if (s.tags && (!compiled || compiled(n))) cand.add(n.id);
      }
    }
    let nodeIds;
    let reason = '';
    if (localMode) {
      if (!centerId) {
        return { nodes: [], edges: [], reason: 'no-center', stats: { notes: 0, totalNotes, links: 0, totalLinks, tags: 0, attachments: 0, missing: 0 } };
      }
      const center = m.byId.get(centerId);
      if (!center || center.kind !== 'note') {
        return { nodes: [], edges: [], reason: 'missing-center', stats: { notes: 0, totalNotes, links: 0, totalLinks, tags: 0, attachments: 0, missing: 0 } };
      }
      const allow = (n) => {
        if (!n) return false;
        if (n.kind === 'note') {
          if (matchesExclude(n, exclude)) return false;
          if (compiled && !compiled(n)) return false;
          return true;
        }
        if (n.kind === 'missing') return !s.existingOnly && (!compiled || compiled(n));
        if (n.kind === 'attachment') return s.attachments && !matchesExclude(n, exclude) && (!compiled || compiled(n));
        if (n.kind === 'tag') return s.tags && (!compiled || compiled(n));
        return false;
      };
      if (!allow(center)) {
        return { nodes: [], edges: [], reason: 'filtered-center', stats: { notes: 0, totalNotes, links: 0, totalLinks, tags: 0, attachments: 0, missing: 0 } };
      }
      const depth = clamp(Math.round(Number(s.localDepth) || 2), 1, 5);
      const dist = new Map([[centerId, 0]]);
      const queue = [centerId];
      while (queue.length) {
        const cur = queue.shift();
        const d = dist.get(cur);
        if (d >= depth) continue;
        const nbs = m.adjacency.get(cur) || new Set();
        for (const nb of nbs) {
          if (dist.has(nb)) continue;
          const nn = m.byId.get(nb);
          if (!allow(nn)) continue;
          dist.set(nb, d + 1);
          queue.push(nb);
        }
      }
      nodeIds = new Set(dist.keys());
    } else {
      nodeIds = new Set(cand);
    }
    let edges = m.edges.filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
    const connected = new Set();
    edges.forEach((e) => { connected.add(e.from); connected.add(e.to); });
    for (const id of Array.from(nodeIds)) {
      const n = m.byId.get(id);
      if (n.kind !== 'note' && !connected.has(id)) nodeIds.delete(id);
    }
    edges = edges.filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
    const nodes = Array.from(nodeIds).map((id) => m.byId.get(id));
    if (!nodes.length) {
      reason = compiled || exclude.length ? 'filtered-empty' : (localMode ? 'no-center' : 'empty');
    }
    const stats = {
      notes: nodes.filter((n) => n.kind === 'note').length,
      totalNotes,
      links: edges.filter((e) => e.kind === 'link').length,
      totalLinks,
      tags: nodes.filter((n) => n.kind === 'tag').length,
      attachments: nodes.filter((n) => n.kind === 'attachment').length,
      missing: nodes.filter((n) => n.kind === 'missing').length,
    };
    return { nodes, edges, reason, stats, centerId: localMode ? centerId : '' };
  }

  // ---------- vis 加载 ----------
  function ensureVis() {
    if (window.vis && window.vis.Network && window.vis.DataSet) return Promise.resolve(true);
    if (state.visPromise) return state.visPromise;
    if (typeof window.loadLazyLib !== 'function') return Promise.resolve(false);
    const p = window.loadLazyLib('vis');
    const wait = (p && typeof p.then === 'function')
      ? p
      : new Promise((resolve) => {
        const t0 = nowMs();
        const tick = () => {
          if (window.vis && window.vis.Network) return resolve(true);
          if (nowMs() - t0 > 8000) return resolve(false);
          setTimeout(tick, 80);
        };
        tick();
      });
    const timeout = new Promise((resolve) => setTimeout(() => resolve(false), 8000));
    state.visPromise = Promise.race([wait, timeout])
      .then((v) => v !== false && !!(window.vis && window.vis.Network && window.vis.DataSet))
      .catch(() => false)
      .then((ok) => { if (!ok) state.visPromise = null; return ok; });
    return state.visPromise;
  }

  // ---------- DOM 初始化 ----------
  function init(ctx) {
    state.ctx = ctx || {};
    const root = state.ctx.root ? state.ctx.root() : document.getElementById('nt-graph-view');
    if (!root) return;
    state.root = root;
    if (state.inited) return;
    state.inited = true;
    state.settings = loadSettings();
    state.posCache = loadPositions();
    root.innerHTML = [
      '<div class="ntgv-toolbar" role="toolbar" aria-label="图谱工具">',
      '  <div class="ntgv-search">',
      '    <svg class="ic"><use href="#i-search"/></svg>',
      '    <input id="ntgv-search" type="text" autocomplete="off" spellcheck="false" aria-label="筛选图谱节点" placeholder="筛选：标题 / 路径，支持 tag: file: path: content: -排除 OR">',
      '    <button type="button" id="ntgv-search-clear" class="ntgv-ibtn hidden" title="清空筛选" aria-label="清空筛选"><svg class="ic"><use href="#i-x"/></svg></button>',
      '  </div>',
      '  <div class="ntgv-seg" role="group" aria-label="图谱范围">',
      '    <button type="button" id="ntgv-mode-global" class="ntgv-seg-btn active" title="查看全部笔记（F）">全局图</button>',
      '    <button type="button" id="ntgv-mode-local" class="ntgv-seg-btn" title="只查看当前笔记关系网（L）">局部图</button>',
      '  </div>',
      '  <label class="ntgv-depth hidden" id="ntgv-depth-wrap" title="局部图向外展开的层数（1–5）"><span>深度</span><input id="ntgv-depth" type="range" min="1" max="5" step="1" value="2"><output id="ntgv-depth-val">2</output></label>',
      '  <span class="ntgv-grow"></span>',
      '  <div class="ntgv-actions">',
      '    <button type="button" id="ntgv-zoom-out" class="ntgv-tbtn" title="缩小（-）" aria-label="缩小">−</button>',
      '    <button type="button" id="ntgv-zoom-in" class="ntgv-tbtn" title="放大（+）" aria-label="放大">+</button>',
      '    <button type="button" id="ntgv-fit" class="ntgv-tbtn" title="适应画布（0 / 双击空白处）"><svg class="ic"><use href="#i-win-max"/></svg><span>适应</span></button>',
      '    <button type="button" id="ntgv-focus" class="ntgv-tbtn" title="专注模式：隐藏左右栏，全幅查看" aria-pressed="false"><svg class="ic"><use href="#i-sidebar"/></svg><span>全屏</span></button>',
      '    <button type="button" id="ntgv-relayout" class="ntgv-tbtn" title="清空保存的坐标并重新计算布局"><svg class="ic"><use href="#i-refresh"/></svg><span>重新布局</span></button>',
      '    <button type="button" id="ntgv-anim" class="ntgv-tbtn" title="按创建时间播放时间流逝动画"><svg class="ic"><use href="#i-play"/></svg><span>时间流逝</span></button>',
      '    <button type="button" id="ntgv-export" class="ntgv-tbtn" title="导出当前图谱为 PNG"><svg class="ic"><use href="#i-download"/></svg><span>导出</span></button>',
      '    <button type="button" id="ntgv-settings" class="ntgv-tbtn" title="图谱设置（筛选 / 分组 / 显示 / 力）" aria-expanded="false"><svg class="ic"><use href="#i-gear"/></svg><span>设置</span></button>',
      '  </div>',
      '</div>',
      '<div class="ntgv-stage" id="ntgv-stage">',
      '  <div id="ntgv-graph" class="notes-graph ntgv-graph" tabindex="0" role="application" aria-label="笔记关系图画布"></div>',
      '  <div id="ntgv-empty" class="ntgv-empty hidden"></div>',
      '  <div id="ntgv-tip" class="ntgv-tip hidden" role="tooltip"></div>',
      '  <div id="ntgv-legend" class="ntgv-legend"></div>',
      '  <aside id="ntgv-panel" class="ntgv-panel hidden" aria-label="图谱设置">',
      '    <div class="ntgv-panel-head"><b>图谱设置</b><button type="button" id="ntgv-panel-close" class="ntgv-ibtn" title="关闭设置" aria-label="关闭设置"><svg class="ic"><use href="#i-x"/></svg></button></div>',
      '    <div class="ntgv-panel-body">',
      '      <details class="ntgv-sec" open><summary>筛选</summary>',
      '        <label class="ntgv-check"><input type="checkbox" id="ntgv-f-tags"><span>显示标签节点（#tag）</span></label>',
      '        <label class="ntgv-check"><input type="checkbox" id="ntgv-f-attach"><span>显示附件节点</span></label>',
      '        <label class="ntgv-check"><input type="checkbox" id="ntgv-f-existing"><span>仅现有文件（隐藏缺失目标）</span></label>',
      '        <label class="ntgv-check"><input type="checkbox" id="ntgv-f-orphans"><span>显示孤立笔记</span></label>',
      '        <label class="ntgv-field"><span>排除路径（每行一个，支持 * 与 **）</span><textarea id="ntgv-f-exclude" rows="2" spellcheck="false" placeholder="templates/&#10;*.draft.md"></textarea></label>',
      '        <p class="ntgv-hint">搜索语法：普通词（标题/路径/标签/正文）、<code>-排除</code>、<code>"短语"</code>、<code>OR</code>、<code>( )</code>、<code>file:</code>、<code>path:</code>、<code>tag:#标签</code>、<code>content:</code>。</p>',
      '      </details>',
      '      <details class="ntgv-sec" open><summary>分组（按搜索条件着色）</summary>',
      '        <div id="ntgv-groups" class="ntgv-groups"></div>',
      '        <button type="button" id="ntgv-group-add" class="ntgv-mini-btn"><svg class="ic"><use href="#i-plus"/></svg>新建分组</button>',
      '      </details>',
      '      <details class="ntgv-sec" open><summary>显示</summary>',
      '        <label class="ntgv-check"><input type="checkbox" id="ntgv-d-arrows"><span>箭头（链接方向）</span></label>',
      '        <label class="ntgv-slider"><span>文字淡出阈值</span><input id="ntgv-d-fade" type="range" min="0" max="2" step="0.05"><output id="ntgv-d-fade-val"></output></label>',
      '        <label class="ntgv-slider"><span>节点大小</span><input id="ntgv-d-size" type="range" min="0.5" max="2" step="0.1"><output id="ntgv-d-size-val"></output></label>',
      '        <label class="ntgv-slider"><span>连线粗细</span><input id="ntgv-d-width" type="range" min="0.5" max="3" step="0.1"><output id="ntgv-d-width-val"></output></label>',
      '        <p class="ntgv-hint">文字淡出阈值：0 = 始终显示；缩放低于阈值时标签逐渐变淡，适合大图。</p>',
      '      </details>',
      '      <details class="ntgv-sec" open><summary>力（拖动后自动重新稳定）</summary>',
      '        <label class="ntgv-slider"><span>中心力</span><input id="ntgv-p-center" type="range" min="0" max="2" step="0.1"><output id="ntgv-p-center-val"></output></label>',
      '        <label class="ntgv-slider"><span>排斥力</span><input id="ntgv-p-repel" type="range" min="0" max="2" step="0.1"><output id="ntgv-p-repel-val"></output></label>',
      '        <label class="ntgv-slider"><span>连线拉力</span><input id="ntgv-p-link" type="range" min="0" max="2" step="0.1"><output id="ntgv-p-link-val"></output></label>',
      '        <label class="ntgv-slider"><span>连线距离</span><input id="ntgv-p-dist" type="range" min="40" max="260" step="5"><output id="ntgv-p-dist-val"></output></label>',
      '      </details>',
      '    </div>',
      '    <div class="ntgv-panel-foot">',
      '      <button type="button" id="ntgv-refresh" class="ntgv-mini-btn"><svg class="ic"><use href="#i-refresh"/></svg>重新加载数据</button>',
      '      <button type="button" id="ntgv-reset-settings" class="ntgv-mini-btn"><svg class="ic"><use href="#i-reset"/></svg>恢复默认设置</button>',
      '    </div>',
      '  </aside>',
      '</div>',
    ].join('');
    const q = (s) => $(s, root);
    state.dom = {
      root, stage: q('#ntgv-stage'), graph: q('#ntgv-graph'), empty: q('#ntgv-empty'), tip: q('#ntgv-tip'),
      legend: q('#ntgv-legend'), panel: q('#ntgv-panel'),
      search: q('#ntgv-search'), searchClear: q('#ntgv-search-clear'),
      modeGlobal: q('#ntgv-mode-global'), modeLocal: q('#ntgv-mode-local'),
      depthWrap: q('#ntgv-depth-wrap'), depth: q('#ntgv-depth'), depthVal: q('#ntgv-depth-val'),
      zoomOut: q('#ntgv-zoom-out'), zoomIn: q('#ntgv-zoom-in'), fit: q('#ntgv-fit'),
      focus: q('#ntgv-focus'), relayout: q('#ntgv-relayout'), anim: q('#ntgv-anim'),
      exportBtn: q('#ntgv-export'), settingsBtn: q('#ntgv-settings'),
      panelClose: q('#ntgv-panel-close'), fTags: q('#ntgv-f-tags'), fAttach: q('#ntgv-f-attach'),
      fExisting: q('#ntgv-f-existing'), fOrphans: q('#ntgv-f-orphans'), fExclude: q('#ntgv-f-exclude'),
      groups: q('#ntgv-groups'), groupAdd: q('#ntgv-group-add'),
      dArrows: q('#ntgv-d-arrows'), dFade: q('#ntgv-d-fade'), dFadeVal: q('#ntgv-d-fade-val'),
      dSize: q('#ntgv-d-size'), dSizeVal: q('#ntgv-d-size-val'), dWidth: q('#ntgv-d-width'), dWidthVal: q('#ntgv-d-width-val'),
      pCenter: q('#ntgv-p-center'), pCenterVal: q('#ntgv-p-center-val'), pRepel: q('#ntgv-p-repel'), pRepelVal: q('#ntgv-p-repel-val'),
      pLink: q('#ntgv-p-link'), pLinkVal: q('#ntgv-p-link-val'), pDist: q('#ntgv-p-dist'), pDistVal: q('#ntgv-p-dist-val'),
      refresh: q('#ntgv-refresh'), reset: q('#ntgv-reset-settings'),
    };
    wireEvents();
    if (typeof ResizeObserver !== 'undefined') {
      state.ro = new ResizeObserver(() => scheduleResize());
      state.ro.observe(state.dom.stage);
      state.ro.observe(state.dom.graph);
    } else {
      window.addEventListener('resize', scheduleResize);
    }
    syncControls();
    renderGroups();
  }

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); } catch (e) { /* 隐私模式 */ }
  }
  function savePositionsSoon() {
    clearTimeout(state.savePosTimer);
    state.savePosTimer = setTimeout(() => {
      state.savePosTimer = 0;
      try { localStorage.setItem(POS_KEY, JSON.stringify(state.posCache)); } catch (e) { /* 忽略 */ }
    }, 320);
  }
  function copyToClipboard(text) {
    if (state.ctx && typeof state.ctx.copyText === 'function') {
      try { state.ctx.copyText(String(text)); return; } catch (e) { /* 回退 */ }
    }
    try { navigator.clipboard.writeText(String(text)); } catch (e) { /* 忽略 */ }
  }
  function toastMsg(msg, kind) {
    if (state.ctx && typeof state.ctx.toast === 'function') state.ctx.toast(msg, kind);
  }

  function syncControls() {
    const d = state.dom;
    if (!d) return;
    const s = state.settings;
    d.search.value = state.query;
    d.searchClear.classList.toggle('hidden', !state.query);
    d.modeGlobal.classList.toggle('active', s.mode !== 'local');
    d.modeLocal.classList.toggle('active', s.mode === 'local');
    d.depthWrap.classList.toggle('hidden', s.mode !== 'local');
    d.depth.value = String(s.localDepth);
    d.depthVal.textContent = String(s.localDepth);
    d.fTags.checked = !!s.tags;
    d.fAttach.checked = !!s.attachments;
    d.fExisting.checked = !!s.existingOnly;
    d.fOrphans.checked = !!s.orphans;
    d.fExclude.value = s.exclude || '';
    d.dArrows.checked = !!s.arrows;
    d.dFade.value = String(s.fadeThreshold);
    d.dFadeVal.textContent = Number(s.fadeThreshold).toFixed(2);
    d.dSize.value = String(s.nodeSize);
    d.dSizeVal.textContent = Number(s.nodeSize).toFixed(1) + '×';
    d.dWidth.value = String(s.linkThickness);
    d.dWidthVal.textContent = Number(s.linkThickness).toFixed(1) + '×';
    d.pCenter.value = String(s.forces.center);
    d.pCenterVal.textContent = Number(s.forces.center).toFixed(1);
    d.pRepel.value = String(s.forces.repel);
    d.pRepelVal.textContent = Number(s.forces.repel).toFixed(1);
    d.pLink.value = String(s.forces.link);
    d.pLinkVal.textContent = Number(s.forces.link).toFixed(1);
    d.pDist.value = String(s.forces.distance);
    d.pDistVal.textContent = String(Math.round(s.forces.distance));
    d.panel.classList.toggle('hidden', !state.panelOpen);
    d.settingsBtn.setAttribute('aria-expanded', state.panelOpen ? 'true' : 'false');
    d.focus.setAttribute('aria-pressed', state.focusMode ? 'true' : 'false');
    const focusLabel = d.focus.querySelector('span');
    if (focusLabel) focusLabel.textContent = state.focusMode ? '退出全屏' : '全屏';
  }
  function renderGroups() {
    const box = state.dom && state.dom.groups;
    if (!box) return;
    const groups = state.settings.groups || [];
    if (!groups.length) {
      box.innerHTML = '<p class="ntgv-hint">还没有分组。点下方「新建分组」，输入条件后匹配的节点会按颜色高亮。</p>';
      return;
    }
    box.innerHTML = groups.map((g) =>
      '<div class="ntgv-group-row" data-gid="' + esc(g.id) + '">' +
      '<input type="color" class="ntgv-group-color" value="' + esc(g.color) + '" title="分组颜色" aria-label="分组颜色">' +
      '<input type="text" class="ntgv-group-q" value="' + esc(g.query) + '" spellcheck="false" placeholder="条件，如 tag:#想法 或 path:日记/" aria-label="分组匹配条件">' +
      '<button type="button" class="ntgv-ibtn ntgv-group-del" title="删除分组" aria-label="删除分组"><svg class="ic"><use href="#i-trash"/></svg></button>' +
      '</div>').join('');
  }
  function updateToolbar() {
    const d = state.dom;
    if (!d) return;
    const hasNet = !!state.network;
    const loading = state.loading;
    const setDis = (el, dis) => { if (el) el.disabled = !!dis; };
    setDis(d.zoomIn, !hasNet); setDis(d.zoomOut, !hasNet); setDis(d.fit, !hasNet);
    setDis(d.relayout, loading || !state.model); setDis(d.exportBtn, !hasNet);
    setDis(d.refresh, loading);
    const animLabel = d.anim.querySelector('span');
    if (animLabel) animLabel.textContent = state.timelapse.running ? '停止播放' : '时间流逝';
    setDis(d.anim, loading || !hasNet || (!state.layoutReady && !state.timelapse.running));
    d.searchClear.classList.toggle('hidden', !state.query);
  }

  // ---------- 样式计算 ----------
  function labelAlpha() {
    const t = Number(state.settings.fadeThreshold) || 0;
    if (t <= 0) return 1;
    const sc = Number(state.scale) || 1;
    if (sc >= t) return 1;
    const lo = t * 0.45;
    return clamp((sc - lo) / Math.max(0.001, t - lo), 0, 1);
  }
  function groupColorFor(node) {
    for (const g of state.compiledGroups || []) {
      try { if (g.match(node)) return g.color; } catch (e) { /* 忽略 */ }
    }
    return '';
  }
  function dimColor(base, alpha) {
    if (alpha >= 0.999) return base;
    return {
      background: withAlpha(base.background, alpha),
      border: withAlpha(base.border, alpha),
      highlight: base.highlight || base,
      hover: base.hover || base,
    };
  }
  function makeNodeStyle(n, ctx) {
    const th = ctx.th;
    const hoverActive = !!ctx.hoverId;
    const isHover = n.id === ctx.hoverId;
    const isNb = ctx.hoverNodes.has(n.id);
    const dim = hoverActive && !isHover && !isNb ? 0.22 : 1;
    let base;
    let shape = 'dot';
    let dashed = null;
    if (n.kind === 'missing') {
      base = {
        background: th.warnSoft, border: th.warn,
        highlight: { background: th.warnSoft, border: th.warn }, hover: { background: th.warnSoft, border: th.warn },
      };
      dashed = [4, 4];
    } else if (n.kind === 'tag') {
      shape = 'diamond';
      base = {
        background: th.accentSoft, border: th.accent,
        highlight: { background: th.accentSoft, border: th.accent }, hover: { background: th.accentSoft, border: th.accent },
      };
    } else if (n.kind === 'attachment') {
      shape = 'square';
      base = {
        background: th.nodeBg, border: th.edge,
        highlight: { background: th.nodeBg, border: th.accent }, hover: { background: th.nodeBg, border: th.accent },
      };
    } else {
      const gc = groupColorFor(n);
      const bc = (typeof graphNodeColor === 'function' ? graphNodeColor(gc || null, th) : {
        background: gc || th.nodeBg, border: gc || th.nodeBorder,
        highlight: { background: gc || th.nodeBg, border: th.accent }, hover: { background: gc || th.nodeBg, border: th.accent },
      });
      base = bc;
    }
    let size;
    const sc = Number(ctx.settings.nodeSize) || 1;
    if (n.kind === 'tag') size = 9 * sc;
    else if (n.kind === 'attachment') size = 9 * sc;
    else if (n.kind === 'missing') size = 11 * sc;
    else {
      const ref = ctx.refs.get(n.id) || 0;
      size = (13 + Math.min(18, Math.sqrt(ref) * 4.5)) * sc;
      if (n.id === ctx.current) size += 2.5;
    }
    size = Math.max(6, size);
    let borderWidth = 2;
    if (n.id === ctx.current) borderWidth = 3.2;
    if (isHover || (hoverActive && isNb)) borderWidth = Math.max(borderWidth, 3);
    const color = dim < 1 ? dimColor(base, dim) : (isHover || (hoverActive && isNb)
      ? {
        background: base.background,
        border: th.accent,
        highlight: base.highlight || base,
        hover: base.hover || base,
      }
      : base);
    const fontA = clamp(ctx.labelAlpha * (dim < 1 ? 0.28 : 1), 0, 1);
    const fontSize = n.kind === 'tag' || n.kind === 'attachment' ? 11 : 12;
    const font = {
      color: withAlpha(th.font, fontA),
      size: fontSize,
      strokeWidth: 3,
      strokeColor: withAlpha(th.labelBg, fontA),
    };
    const out = {
      id: n.id, label: n.label, shape, size, borderWidth, color, font,
    };
    if (dashed) out.shapeProperties = { borderDashes: dashed };
    return out;
  }
  function makeEdgeStyle(e, ctx) {
    const th = ctx.th;
    const thk = Number(ctx.settings.linkThickness) || 1;
    let color = th.edge;
    let width = 1.3 * thk;
    let arrows = !!ctx.settings.arrows && e.kind === 'link';
    let dashes = false;
    if (e.kind === 'tag') {
      color = withAlpha(th.accent, 0.7);
      width = Math.max(0.8, 1.1 * thk);
      dashes = [3, 4];
    } else if (e.kind === 'attachment') {
      color = withAlpha(th.edge, 0.75);
      width = Math.max(0.8, 1.0 * thk);
      dashes = [2, 4];
    }
    if (ctx.hoverId) {
      if (ctx.hoverEdges.has(e.id)) {
        color = th.accent;
        width = Math.max(2.2, width + 1.2);
      } else {
        color = withAlpha(color, 0.12);
        width = Math.max(0.6, width * 0.8);
      }
    }
    return {
      id: e.id, from: e.from, to: e.to,
      color: { color, highlight: color, hover: color },
      width,
      arrows: { to: { enabled: arrows, scaleFactor: 0.55 } },
      dashes,
      smooth: false,
    };
  }
  function styleCtx() {
    return {
      th: themeNow(), hoverId: state.hoverId, hoverNodes: state.hoverNodes, hoverEdges: state.hoverEdges,
      labelAlpha: state.labelAlpha, settings: state.settings, current: state.current,
      refs: state.model ? state.model.refs : new Map(),
    };
  }
  function applyStylesToNetwork() {
    if (!state.network || !state.ds || !state.modelVisible) return;
    const ctx = styleCtx();
    try {
      state.ds.nodes.update(state.modelVisible.nodes.map((n) => makeNodeStyle(n, ctx)));
      state.ds.edges.update(state.modelVisible.edges.map((e) => makeEdgeStyle(e, ctx)));
    } catch (e) { /* 图谱销毁瞬间忽略 */ }
  }
  function scheduleRestyle() {
    if (state.styleRaf) return;
    state.styleRaf = requestAnimationFrame(() => {
      state.styleRaf = 0;
      applyStylesToNetwork();
    });
  }

  // ---------- 力参数与物理 ----------
  function forceOptions() {
    const f = state.settings.forces || {};
    const center = clamp(Number(f.center) || 0, 0, 2);
    const repel = clamp(Number(f.repel) || 1, 0, 2);
    const link = clamp(Number(f.link) || 0, 0, 2);
    const distance = clamp(Number(f.distance) || 120, 40, 260);
    return {
      barnesHut: {
        gravitationalConstant: -6000 * repel,
        centralGravity: 0.3 * center,
        springLength: distance,
        springConstant: 0.04 * link,
        damping: 0.2,
        avoidOverlap: 0.2,
      },
      maxVelocity: 50,
      minVelocity: 0.75,
    };
  }
  function runPhysics() {
    if (!state.network) return;
    stopTimelapse(false);
    if (!state.pendingView) state.pendingView = captureView();
    state.layoutReady = false;
    try {
      state.network.setOptions({
        physics: Object.assign({ enabled: true }, forceOptions(), {
          stabilization: { enabled: true, iterations: 150, fit: false, updateInterval: 25 },
        }),
      });
      state.network.stabilize(150);
    } catch (e) { state.layoutReady = true; }
    scheduleSettleFinish();
    updateToolbar();
    updateLegend();
  }

  // ---------- 网络销毁 / 视图 ----------
  function captureView() {
    if (!state.network) return state.view;
    try {
      return { pos: state.network.getViewPosition(), scale: state.network.getScale() };
    } catch (e) {
      return state.view;
    }
  }
  function destroyNetwork() {
    clearTimeout(state.settleTimer);
    state.settleTimer = 0;
    if (state.network) {
      try { state.network.destroy(); } catch (e) { /* 忽略 */ }
    }
    state.network = null;
    state.ds = null;
    state.layoutReady = false;
    state.hoverId = '';
    state.hoverNodes = new Set();
    state.hoverEdges = new Set();
    state.styleRaf && cancelAnimationFrame(state.styleRaf);
    state.styleRaf = 0;
  }
  function finishPhysics(net) {
    if (!net || state.network !== net) return;
    clearTimeout(state.settleTimer);
    state.settleTimer = 0;
    capturePositions();
    try { net.setOptions({ physics: { enabled: false } }); } catch (e) { /* 忽略 */ }
    state.layoutReady = true;
    updateToolbar();
    updateLegend();
    const pending = state.pendingView || null;
    state.pendingView = null;
    if (pending && pending.pos) restoreViewNow(pending);
    else requestAnimationFrame(() => { if (state.network === net) fitView(false); });
  }
  function scheduleSettleFinish() {
    clearTimeout(state.settleTimer);
    const net = state.network;
    if (!net) return;
    const settle = () => {
      if (state.network !== net || state.layoutReady) return;
      finishPhysics(net);
    };
    if (!net._gmSettleWired) {
      net._gmSettleWired = true;
      try {
        net.on('stabilizationIterationsDone', settle);
        net.on('stabilized', settle);
      } catch (e) { /* 忽略 */ }
    }
    state.settleHandler = settle;
    state.settleTimer = setTimeout(settle, 3200);
  }
  function capturePositions(ids) {
    if (!state.network) return;
    let pos = {};
    try { pos = state.network.getPositions(ids && ids.length ? ids : undefined); } catch (e) { return; }
    let changed = false;
    Object.keys(pos).forEach((id) => {
      const p = pos[id];
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
      const old = state.posCache[id];
      if (!old || Math.abs(old.x - p.x) > 0.5 || Math.abs(old.y - p.y) > 0.5) {
        state.posCache[id] = { x: p.x, y: p.y };
        changed = true;
      }
    });
    if (changed) savePositionsSoon();
  }
  function restoreViewNow(v) {
    if (!state.network || !v || !v.pos) return;
    try { state.network.moveTo({ position: v.pos, scale: v.scale || 1, animation: false }); } catch (e) { /* 忽略 */ }
  }
  function fitView(animated) {
    if (!state.network) return;
    try {
      state.network.fit({ animation: animated ? { duration: 260 } : false });
      state.view = captureView();
    } catch (e) { /* 忽略 */ }
  }
  function focusCurrent() {
    if (!state.network) return;
    const id = state.settings.mode === 'local' ? (state.localCenter || state.current) : state.current;
    const node = id && state.modelVisible ? state.modelVisible.nodes.find((n) => n.id === id) : null;
    if (!node) { toastMsg('当前笔记不在可视图谱中'); return; }
    try { state.network.focus(id, { scale: Math.max(1.05, state.network.getScale() || 1), animation: { duration: 260 } }); } catch (e) { /* 忽略 */ }
  }
  function zoomBy(factor) {
    if (!state.network) return;
    try {
      const scale = clamp((state.network.getScale() || 1) * factor, 0.05, 8);
      const pos = state.network.getViewPosition();
      state.network.moveTo({ position: pos, scale, animation: { duration: 140 } });
    } catch (e) { /* 忽略 */ }
  }
  function resizeNetwork() {
    if (!state.network || !state.dom) return;
    const el = state.dom.graph;
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return;
    try {
      state.network.setSize(w + 'px', h + 'px');
      state.network.redraw();
    } catch (e) { /* 忽略 */ }
  }
  function scheduleResize() {
    if (state.resizeRaf) return;
    state.resizeRaf = requestAnimationFrame(() => {
      state.resizeRaf = 0;
      if (!state.active) return;
      resizeNetwork();
    });
  }
  function scheduleFitAfterResize() {
    requestAnimationFrame(() => {
      if (!state.active) return;
      resizeNetwork();
    });
  }

  // ---------- 提示 / 右键菜单 ----------
  function positionTip() {
    const d = state.dom;
    if (!d || d.tip.classList.contains('hidden')) return;
    const stage = d.stage.getBoundingClientRect();
    const tip = d.tip;
    const w = tip.offsetWidth || 220;
    const h = tip.offsetHeight || 70;
    let x = state.pointer.x + 14;
    let y = state.pointer.y + 14;
    if (x + w > stage.width - 8) x = Math.max(8, state.pointer.x - w - 14);
    if (y + h > stage.height - 8) y = Math.max(8, state.pointer.y - h - 14);
    tip.style.left = Math.round(x) + 'px';
    tip.style.top = Math.round(y) + 'px';
  }
  function showTip(id) {
    const d = state.dom;
    if (!d || !state.model) return;
    const n = state.model.byId.get(id);
    if (!n) return;
    const refs = state.model.refs.get(id) || 0;
    const outs = state.model.outCounts.get(id) || 0;
    let sub = '';
    if (n.kind === 'note') sub = n.folder === '/' ? '根目录' : n.folder;
    else if (n.kind === 'tag') sub = '标签';
    else if (n.kind === 'attachment') sub = '附件';
    else sub = '缺失目标 · 点击创建';
    let extra = '';
    if (n.kind === 'note') {
      const tagText = n.tags && n.tags.length ? '标签 ' + n.tags.map((t) => '#' + t).join(' ') : '无标签';
      extra = '入链 ' + refs + ' · 出链 ' + outs + ' · ' + tagText;
    } else if (n.kind === 'missing') {
      extra = '点击创建这篇笔记';
    } else if (n.kind === 'tag') {
      extra = '点击按此标签筛选';
    } else if (n.kind === 'attachment') {
      extra = '被引用 ' + refs + ' 次';
    }
    d.tip.innerHTML = '<b>' + esc(n.label) + '</b><span class="ntgv-tip-sub">' + esc(sub) + '</span>' +
      (extra ? '<span class="ntgv-tip-extra">' + esc(extra) + '</span>' : '');
    d.tip.classList.remove('hidden');
    positionTip();
  }
  function hideTip() {
    if (state.dom && state.dom.tip) state.dom.tip.classList.add('hidden');
  }
  function closeCtxMenu() {
    if (state.ctxMenu) {
      const el = state.ctxMenu;
      state.ctxMenu = null;
      if (el._outside) document.removeEventListener('pointerdown', el._outside, true);
      if (el.parentNode) el.parentNode.removeChild(el);
    }
  }
  function showCtxMenu(x, y, node) {
    closeCtxMenu();
    const el = document.createElement('div');
    el.className = 'ntgv-ctx';
    const items = [];
    if (node.kind === 'note') {
      items.push({ k: 'open', label: '打开笔记' });
      items.push({ k: 'local', label: '以此笔记为中心查看局部图' });
      items.push({ k: 'copy-link', label: '复制双链 [[标题]]' });
      items.push({ k: 'copy-path', label: '复制路径' });
    } else if (node.kind === 'missing') {
      items.push({ k: 'create', label: '创建这篇笔记' });
      items.push({ k: 'copy-label', label: '复制目标名' });
    } else if (node.kind === 'tag') {
      items.push({ k: 'filter-tag', label: '按此标签筛选' });
      items.push({ k: 'copy-tag', label: '复制标签' });
    } else if (node.kind === 'attachment') {
      items.push({ k: 'copy-path', label: '复制路径' });
      items.push({ k: 'copy-label', label: '复制文件名' });
    }
    el.innerHTML = items.map((it) => '<button type="button" class="ntgv-ctx-item" data-k="' + it.k + '">' + esc(it.label) + '</button>').join('');
    document.body.appendChild(el);
    const w = el.offsetWidth || 200;
    const h = el.offsetHeight || 140;
    el.style.left = clamp(x, 8, window.innerWidth - w - 8) + 'px';
    el.style.top = clamp(y, 8, window.innerHeight - h - 8) + 'px';
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-k]');
      if (!b) return;
      const k = b.dataset.k;
      closeCtxMenu();
      if (k === 'open' && state.ctx.openNote) state.ctx.openNote(node.id);
      else if (k === 'local') {
        state.localCenter = node.id;
        state.settings.mode = 'local';
        saveSettings();
        syncControls();
        rebuild({ fit: true });
      } else if (k === 'create' && state.ctx.createNote) state.ctx.createNote(node.label);
      else if (k === 'copy-link') copyToClipboard('[[' + node.label + ']]');
      else if (k === 'copy-path') copyToClipboard(node.id);
      else if (k === 'copy-label' || k === 'copy-tag') copyToClipboard(node.label);
      else if (k === 'filter-tag') {
        setQuery('tag:' + node.label.replace(/^#+/, ''));
      }
    });
    state.ctxMenu = el;
    el._outside = (ev) => {
      if (!el.contains(ev.target)) closeCtxMenu();
    };
    document.addEventListener('pointerdown', el._outside, true);
  }

  // ---------- 空态 / 图例 ----------
  function showEmpty(kind, detail) {
    const d = state.dom;
    if (!d) return;
    if (!kind) {
      d.empty.classList.add('hidden');
      d.empty.innerHTML = '';
      return;
    }
    let html = '';
    if (kind === 'loading') {
      html = '<div class="ntgv-empty-card"><span class="ntgv-spinner" aria-hidden="true"></span><div class="ntgv-empty-title">正在加载图谱…</div></div>';
    } else if (kind === 'error') {
      html = '<div class="ntgv-empty-card"><div class="ntgv-empty-title">图谱加载失败</div><div class="ntgv-empty-sub">' +
        esc(detail || '请稍后重试') + '</div><button type="button" id="ntgv-retry" class="primary">重试</button></div>';
    } else if (kind === 'no-notes') {
      html = '<div class="ntgv-empty-card"><div class="ntgv-empty-title">还没有笔记</div><div class="ntgv-empty-sub">用 [[双链]] 把笔记互相关联后，这里会长出关系网络。</div></div>';
    } else if (kind === 'no-center') {
      html = '<div class="ntgv-empty-card"><div class="ntgv-empty-title">还没有中心笔记</div><div class="ntgv-empty-sub">先在左侧打开一篇笔记，再切到「局部图」查看它的关系网。</div></div>';
    } else if (kind === 'missing-center') {
      html = '<div class="ntgv-empty-card"><div class="ntgv-empty-title">当前笔记不在图谱中</div><div class="ntgv-empty-sub">请从左侧重新选择一篇笔记，或切回「全局图」。</div></div>';
    } else if (kind === 'filtered-center') {
      html = '<div class="ntgv-empty-card"><div class="ntgv-empty-title">当前笔记被筛选条件隐藏了</div><div class="ntgv-empty-sub">清空搜索或调整「设置 → 筛选」后再查看局部图。</div></div>';
    } else {
      html = '<div class="ntgv-empty-card"><div class="ntgv-empty-title">当前筛选条件下没有可显示的节点</div><div class="ntgv-empty-sub">试试清空搜索、打开「显示孤立笔记」或调整排除路径。</div></div>';
    }
    d.empty.innerHTML = html;
    d.empty.classList.remove('hidden');
    const retry = $('#ntgv-retry', d.empty);
    if (retry) retry.onclick = () => { loadAndRender({ preserveView: true }); };
  }
  function emptyMessageFor(reason) {
    if (reason === 'no-notes') return 'no-notes';
    if (reason === 'no-center') return 'no-center';
    if (reason === 'missing-center') return 'missing-center';
    if (reason === 'filtered-center') return 'filtered-center';
    return 'filtered';
  }
  function updateLegend() {
    const d = state.dom;
    if (!d || !d.legend) return;
    const model = state.modelVisible;
    if (!model || !model.stats) { d.legend.innerHTML = ''; return; }
    const st = model.stats;
    const parts = [];
    if (state.settings.mode === 'local') {
      const cid = model.centerId || state.current;
      const cn = cid && state.model ? state.model.byId.get(cid) : null;
      parts.push('<span class="ntgv-lg-item ntgv-lg-strong">局部图 · ' + esc(cn ? cn.label : '未打开笔记') + ' · 深度 ' + state.settings.localDepth + '</span>');
    }
    parts.push('<span class="ntgv-lg-item">笔记 <b>' + st.notes + '</b>/' + st.totalNotes + '</span>');
    parts.push('<span class="ntgv-lg-item">链接 <b>' + st.links + '</b>/' + st.totalLinks + '</span>');
    if (state.settings.tags) parts.push('<span class="ntgv-lg-item">标签 <b>' + st.tags + '</b></span>');
    if (state.settings.attachments) parts.push('<span class="ntgv-lg-item">附件 <b>' + st.attachments + '</b></span>');
    if (!state.settings.existingOnly && st.missing) parts.push('<span class="ntgv-lg-item">缺失 <b>' + st.missing + '</b></span>');
    if (!state.layoutReady && state.network) parts.push('<span class="ntgv-lg-item ntgv-lg-warn">布局中…</span>');
    if (state.timelapse.running) parts.push('<span class="ntgv-lg-item ntgv-lg-warn">时间流逝 ' + state.timelapse.done + '/' + state.timelapse.total + '</span>');
    parts.push('<span class="ntgv-lg-item ntgv-lg-zoom" title="当前缩放">' + Math.round((state.scale || 1) * 100) + '%</span>');
    d.legend.innerHTML = parts.join('');
  }

  // ---------- 渲染 ----------
  function seedPositions(nodes, edges, positions) {
    const pMap = new Map(Object.entries(positions));
    const adj = new Map();
    const add = (a, b) => {
      if (!adj.has(a)) adj.set(a, []);
      if (!adj.has(b)) adj.set(b, []);
      adj.get(a).push(b); adj.get(b).push(a);
    };
    edges.forEach((e) => add(e.from, e.to));
    let missing = 0;
    const missingIds = nodes.filter((n) => !pMap.has(n.id)).map((n) => n.id);
    missingIds.forEach((id) => pMap.delete(id));
    const hashAngle = (id) => {
      let h = 0;
      for (let i = 0; i < id.length; i++) h = ((h * 31) + id.charCodeAt(i)) >>> 0;
      return (h % 360) * Math.PI / 180;
    };
    let placed = 0;
    for (const id of missingIds) {
      const nbs = adj.get(id) || [];
      let base = null;
      for (const nb of nbs) { if (pMap.has(nb)) { base = pMap.get(nb); break; } }
      if (base) {
        const a = hashAngle(id);
        const dist = 55 + (placed % 5) * 14;
        pMap.set(id, { x: base.x + Math.cos(a) * dist, y: base.y + Math.sin(a) * dist });
      } else {
        const a = (placed * 2.39996);
        const r = 40 + Math.sqrt(placed + 1) * 52;
        pMap.set(id, { x: Math.cos(a) * r, y: Math.sin(a) * r });
      }
      placed++;
      missing++;
    }
    return { positions: pMap, missing };
  }
  function rebuild(opts = {}) {
    if (!state.active || !state.dom) return;
    const seq = ++state.renderSeq;
    stopTimelapse(true);
    closeCtxMenu();
    hideTip();
    const oldView = opts.fit ? null : captureView();
    if (oldView) state.view = oldView;
    state.hoverId = '';
    state.hoverNodes = new Set();
    state.hoverEdges = new Set();
    destroyNetwork();
    updateToolbar();
    if (!state.model) return;
    const model = computeVisible();
    state.modelVisible = model;
    if (model.reason) {
      showEmpty(emptyMessageFor(model.reason));
      updateLegend();
      return;
    }
    showEmpty('');
    const vis = window.vis;
    if (!vis || !vis.Network || !vis.DataSet) {
      showEmpty('loading');
      ensureVis().then((ok) => {
        if (seq !== state.renderSeq || !state.active) return;
        if (ok) rebuild(opts);
        else showEmpty('error', '图谱库 vis-network 未加载（本地文件缺失且 CDN 不可用）');
      });
      return;
    }
    const nodes = model.nodes;
    const edges = model.edges;
    // UX-19 大图降级：超过上限只绘制连接最多的子图；减弱动效 / 低功耗设备关闭物理动画
    const gLimit = typeof gmGraphDegradeLimit === 'function'
      ? gmGraphDegradeLimit(nodes, edges, { maxNodes: 240 })
      : { nodes: nodes, edges: edges, hiddenNodes: 0, hiddenEdges: 0, degraded: false };
    const drawNodes = gLimit.nodes;
    const drawEdges = gLimit.edges;
    const gReduce = (typeof gmGraphReduceMotion === 'function' && gmGraphReduceMotion())
      || (typeof gmGraphLowPower === 'function' && gmGraphLowPower());
    const positions = {};
    for (const n of drawNodes) {
      const p = state.posCache[n.id];
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) positions[n.id] = { x: p.x, y: p.y };
    }
    const seeded = seedPositions(drawNodes, drawEdges, positions);
    const runPhysics = (opts.physics === true || seeded.missing > 0) && !(gLimit.degraded || gReduce);
    state.scale = 1;
    state.labelAlpha = labelAlpha();
    const ctx = styleCtx();
    const nodeItems = drawNodes.map((n) => {
      const p = seeded.positions.get(n.id) || { x: 0, y: 0 };
      return Object.assign({ id: n.id, label: n.label, x: p.x, y: p.y }, makeNodeStyle(n, ctx));
    });
    const edgeItems = drawEdges.map((e) => makeEdgeStyle(e, ctx));
    let ds;
    let net;
    try {
      ds = { nodes: new vis.DataSet(nodeItems), edges: new vis.DataSet(edgeItems) };
      const physicsOpt = runPhysics
        ? Object.assign({ enabled: true }, forceOptions(), {
          stabilization: { enabled: true, iterations: 180, fit: false, updateInterval: 25 },
        })
        : { enabled: false };
      net = new vis.Network(state.dom.graph, ds, {
        physics: physicsOpt,
        interaction: { hover: true, dragNodes: true, dragView: true, zoomView: true, navigationButtons: false, keyboard: false, multiselect: false, tooltipDelay: 999999 },
        layout: { improvedLayout: drawNodes.length <= 500, randomSeed: 42 },
        nodes: { shape: 'dot', borderWidth: 2 },
        edges: { smooth: false },
        locale: 'cn', locales: typeof VIS_LOCALES !== 'undefined' ? VIS_LOCALES : undefined,
      });
    } catch (err) {
      state.network = null;
      state.ds = null;
      state.layoutReady = false;
      showEmpty('error', (err && err.message) ? err.message : String(err));
      return;
    }
    state.network = net;
    state.ds = ds;
    state.layoutReady = !runPhysics;
    state.pendingView = oldView && oldView.pos ? oldView : null;
    wireNetwork(net, ds);
    resizeNetwork();
    if (runPhysics) {
      scheduleSettleFinish();
    } else {
      state.pendingView = null;
      requestAnimationFrame(() => {
        if (state.network !== net) return;
        if (oldView && oldView.pos) restoreViewNow(oldView);
        else fitView(false);
      });
    }
    updateToolbar();
    updateLegend();
    updateZoomText();
    if (typeof gmGraphMountSummary === 'function') {
      gmGraphMountSummary(state.dom.graph, nodes, edges, {
        title: '笔记关系图谱',
        note: gLimit.degraded
          ? ('节点 / 连线较多，已降级为只绘制连接最多的 ' + drawNodes.length + ' 个节点（原 ' + nodes.length + ' 个）'
            + (gReduce ? '，并关闭物理动画' : '') + '。')
          : (gReduce ? '已按减弱动效 / 低功耗设备关闭物理动画。' : ''),
      });
    }
  }
  function updateZoomText() {
    const el = state.dom && state.dom.legend ? state.dom.legend.querySelector('.ntgv-lg-zoom') : null;
    if (el) el.textContent = Math.round((state.scale || 1) * 100) + '%';
  }
  function wireNetwork(net, ds) {
    net.on('click', (params) => {
      closeCtxMenu();
      if (!params || !params.nodes || !params.nodes.length) return;
      const id = params.nodes[0];
      const model = state.model;
      if (!model) return;
      const n = model.byId.get(id);
      if (!n) return;
      if (n.kind === 'note') {
        if (state.ctx.openNote) state.ctx.openNote(id);
      } else if (n.kind === 'missing') {
        if (state.ctx.createNote) state.ctx.createNote(n.label);
      } else if (n.kind === 'tag') {
        setQuery('tag:' + n.label.replace(/^#+/, ''));
      }
    });
    net.on('doubleClick', (params) => {
      if (!params || ((!params.nodes || !params.nodes.length) && (!params.edges || !params.edges.length))) {
        fitView(true);
      }
    });
    net.on('hoverNode', (params) => {
      const id = params && typeof params === 'object' ? (params.node != null ? params.node : (params.nodes && params.nodes[0])) : params;
      if (id == null) return;
      setHover(String(id));
    });
    net.on('blurNode', () => { clearHover(); });
    net.on('dragEnd', (params) => {
      if (params && params.nodes && params.nodes.length) capturePositions(params.nodes);
    });
    net.on('zoom', () => {
      let sc = 1;
      try { sc = net.getScale(); } catch (e) { sc = state.scale; }
      state.scale = sc;
      hideTip();
      updateZoomText();
      const a = labelAlpha();
      if (Math.abs(a - state.labelAlpha) > 0.06) {
        state.labelAlpha = a;
        scheduleRestyle();
      }
    });
    net.on('dragStart', () => { hideTip(); });
  }
  function setHover(id) {
    if (!state.modelVisible || !state.model) return;
    const n = state.model.byId.get(id);
    if (!n) return;
    state.hoverId = id;
    const nodesSet = new Set([id]);
    const edgesSet = new Set();
    for (const e of state.modelVisible.edges) {
      if (e.from === id || e.to === id) {
        edgesSet.add(e.id);
        nodesSet.add(e.from);
        nodesSet.add(e.to);
      }
    }
    state.hoverNodes = nodesSet;
    state.hoverEdges = edgesSet;
    applyStylesToNetwork();
    showTip(id);
  }
  function clearHover() {
    if (!state.hoverId) { hideTip(); return; }
    state.hoverId = '';
    state.hoverNodes = new Set();
    state.hoverEdges = new Set();
    applyStylesToNetwork();
    hideTip();
  }

  // ---------- 数据加载 ----------
  async function loadAndRender(opts = {}) {
    if (!state.active || !state.ctx) return;
    const seq = ++state.loadSeq;
    state.loading = true;
    state.loadError = '';
    const hadModel = !!state.model;
    if (!hadModel) showEmpty('loading');
    updateToolbar();
    try {
      if (typeof state.ctx.loadData !== 'function') throw new Error('缺少图谱数据接口');
      const raw = await state.ctx.loadData();
      if (seq !== state.loadSeq || !state.active) return;
      state.loading = false;
      if (state.ctx.current) state.current = state.ctx.current() || '';
      state.data = raw || { nodes: [], edges: [] };
      state.model = normalizeData(state.data);
      state.compiledGroups = compileGroups();
      state.compiledExclude = compileExcludes(state.settings.exclude);
      if (state.localCenter && !state.model.byId.has(state.localCenter)) state.localCenter = '';
      const fit = opts.fit === true || !state.view;
      rebuild({ preserveView: opts.preserveView !== false, fit });
    } catch (e) {
      if (seq !== state.loadSeq || !state.active) return;
      state.loading = false;
      state.loadError = (e && e.message) ? e.message : String(e);
      state.model = null;
      state.modelVisible = null;
      destroyNetwork();
      showEmpty('error', state.loadError);
      updateToolbar();
      updateLegend();
    }
  }

  // ---------- 搜索 / 事件 ----------
  function setQuery(q) {
    state.query = String(q || '').trim();
    if (state.dom) {
      state.dom.search.value = q || '';
      state.dom.searchClear.classList.toggle('hidden', !state.query);
    }
    rebuild({ preserveView: true, fit: false });
  }
  function onSearchInput() {
    const q = state.dom.search.value;
    state.query = q.trim();
    state.dom.searchClear.classList.toggle('hidden', !state.query);
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      state.searchTimer = 0;
      rebuild({ preserveView: true, fit: false });
    }, 160);
  }
  function scheduleGroupsRestyle() {
    state.compiledGroups = compileGroups();
    applyStylesToNetwork();
  }
  function applyForceChangeSoon() {
    clearTimeout(state.forceTimer);
    state.forceTimer = setTimeout(() => {
      state.forceTimer = 0;
      runPhysics();
    }, 240);
  }
  function wireEvents() {
    const d = state.dom;
    d.search.addEventListener('input', onSearchInput);
    d.search.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        setQuery('');
        d.search.blur();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(state.searchTimer);
        rebuild({ preserveView: true, fit: false });
      }
    });
    d.searchClear.onclick = () => { setQuery(''); d.search.focus(); };
    d.modeGlobal.onclick = () => {
      if (state.settings.mode === 'global') return;
      state.settings.mode = 'global';
      state.localCenter = '';
      saveSettings(); syncControls();
      rebuild({ fit: true });
    };
    d.modeLocal.onclick = () => {
      if (state.settings.mode === 'local') return;
      state.settings.mode = 'local';
      state.current = state.ctx.current ? (state.ctx.current() || '') : state.current;
      saveSettings(); syncControls();
      rebuild({ fit: true });
    };
    d.depth.addEventListener('input', () => {
      state.settings.localDepth = clamp(Math.round(Number(d.depth.value) || 2), 1, 5);
      d.depthVal.textContent = String(state.settings.localDepth);
      saveSettings();
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => { rebuild({ fit: true }); }, 90);
    });
    d.zoomIn.onclick = () => zoomBy(1.25);
    d.zoomOut.onclick = () => zoomBy(0.8);
    d.fit.onclick = () => fitView(true);
    d.relayout.onclick = () => {
      state.posCache = {};
      try { localStorage.removeItem(POS_KEY); } catch (e) { /* 忽略 */ }
      rebuild({ fit: true, physics: true });
      toastMsg('已重新计算布局');
    };
    d.focus.onclick = () => toggleFocus();
    d.anim.onclick = () => toggleTimelapse();
    d.exportBtn.onclick = () => exportPng();
    d.settingsBtn.onclick = () => {
      state.panelOpen = !state.panelOpen;
      syncControls();
    };
    d.panelClose.onclick = () => { state.panelOpen = false; syncControls(); };
    d.refresh.onclick = () => { loadAndRender({ preserveView: true }); };

    const bindFilter = (el, key) => {
      if (!el) return;
      el.addEventListener('change', () => {
        state.settings[key] = !!el.checked;
        saveSettings();
        rebuild({ preserveView: true, fit: false });
      });
    };
    bindFilter(d.fTags, 'tags');
    bindFilter(d.fAttach, 'attachments');
    bindFilter(d.fExisting, 'existingOnly');
    bindFilter(d.fOrphans, 'orphans');
    d.fExclude.addEventListener('input', () => {
      state.settings.exclude = d.fExclude.value;
      saveSettings();
      clearTimeout(state.excludeTimer);
      state.excludeTimer = setTimeout(() => {
        state.excludeTimer = 0;
        state.compiledExclude = compileExcludes(state.settings.exclude);
        rebuild({ preserveView: true, fit: false });
      }, 260);
    });
    d.fExclude.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); d.fExclude.blur(); }
    });

    // groups
    d.groupAdd.onclick = () => {
      const pal = paletteColors();
      const used = new Set((state.settings.groups || []).map((g) => String(g.color).toLowerCase()));
      const color = pal.find((c) => !used.has(c.toLowerCase())) || pal[(state.settings.groups || []).length % pal.length];
      state.settings.groups.push({ id: genId(), query: '', color });
      saveSettings();
      renderGroups();
      const rows = d.groups.querySelectorAll('.ntgv-group-row');
      const last = rows[rows.length - 1];
      const input = last ? last.querySelector('.ntgv-group-q') : null;
      if (input) input.focus();
    };
    d.groups.addEventListener('input', (e) => {
      const row = e.target.closest('.ntgv-group-row');
      if (!row) return;
      const g = (state.settings.groups || []).find((x) => x.id === row.dataset.gid);
      if (!g) return;
      if (e.target.classList.contains('ntgv-group-q')) g.query = e.target.value;
      else if (e.target.classList.contains('ntgv-group-color')) g.color = e.target.value;
      saveSettings();
      scheduleGroupsRestyle();
    });
    d.groups.addEventListener('click', (e) => {
      const del = e.target.closest('.ntgv-group-del');
      if (!del) return;
      const row = del.closest('.ntgv-group-row');
      if (!row) return;
      state.settings.groups = (state.settings.groups || []).filter((x) => x.id !== row.dataset.gid);
      saveSettings();
      renderGroups();
      scheduleGroupsRestyle();
    });
    d.groups.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.target.blur(); }
    });

    d.dArrows.addEventListener('change', () => {
      state.settings.arrows = !!d.dArrows.checked;
      saveSettings();
      if (state.network) {
        const ctx = styleCtx();
        try { state.ds.edges.update(state.modelVisible.edges.map((e) => makeEdgeStyle(e, ctx))); } catch (err) { /* 忽略 */ }
      }
    });
    const bindDisplay = (el, key, fmt) => {
      el.addEventListener('input', () => {
        state.settings[key] = clamp(Number(el.value) || 0, 0, key === 'fadeThreshold' ? 2 : 3);
        if (key === 'nodeSize') state.settings[key] = clamp(Number(el.value) || 1, 0.5, 2);
        if (key === 'linkThickness') state.settings[key] = clamp(Number(el.value) || 1, 0.5, 3);
        saveSettings();
        const out = state.dom[key === 'fadeThreshold' ? 'dFadeVal' : key === 'nodeSize' ? 'dSizeVal' : 'dWidthVal'];
        if (out) out.textContent = fmt(state.settings[key]);
        if (key === 'fadeThreshold') { state.labelAlpha = labelAlpha(); }
        applyStylesToNetwork();
      });
    };
    bindDisplay(d.dFade, 'fadeThreshold', (v) => Number(v).toFixed(2));
    bindDisplay(d.dSize, 'nodeSize', (v) => Number(v).toFixed(1) + '×');
    bindDisplay(d.dWidth, 'linkThickness', (v) => Number(v).toFixed(1) + '×');

    const bindForce = (el, key, fmt, min, max) => {
      el.addEventListener('input', () => {
        state.settings.forces[key] = clamp(Number(el.value) || 0, min, max);
        saveSettings();
        const out = state.dom[key === 'center' ? 'pCenterVal' : key === 'repel' ? 'pRepelVal' : key === 'link' ? 'pLinkVal' : 'pDistVal'];
        if (out) out.textContent = fmt(state.settings.forces[key]);
        applyForceChangeSoon();
      });
    };
    bindForce(d.pCenter, 'center', (v) => Number(v).toFixed(1), 0, 2);
    bindForce(d.pRepel, 'repel', (v) => Number(v).toFixed(1), 0, 2);
    bindForce(d.pLink, 'link', (v) => Number(v).toFixed(1), 0,2);
    bindForce(d.pDist, 'distance', (v) => String(Math.round(v)), 40, 260);

    d.reset.onclick = () => {
      state.settings = defaultSettings();
      saveSettings();
      state.query = '';
      state.localCenter = '';
      state.compiledGroups = compileGroups();
      state.compiledExclude = compileExcludes(state.settings.exclude);
      syncControls();
      renderGroups();
      rebuild({ preserveView: true, fit: false });
      toastMsg('已恢复默认设置');
    };

    // canvas pointer/context/keys
    d.graph.addEventListener('contextmenu', (e) => {
      if (!state.network) return;
      const rect = d.graph.getBoundingClientRect();
      const id = state.network.getNodeAt({ x: e.clientX - rect.left, y: e.clientY - rect.top });
      if (id == null) return;
      e.preventDefault();
      e.stopPropagation();
      const node = state.model ? state.model.byId.get(String(id)) : null;
      if (node) showCtxMenu(e.clientX, e.clientY, node);
    });
    d.stage.addEventListener('mousemove', (e) => {
      const r = d.stage.getBoundingClientRect();
      state.pointer.x = e.clientX - r.left;
      state.pointer.y = e.clientY - r.top;
      if (state.hoverId) positionTip();
    });
    d.stage.addEventListener('mouseleave', () => { hideTip(); });
    d.graph.addEventListener('pointerdown', () => {
      try { d.graph.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
      closeCtxMenu();
    });
    d.graph.addEventListener('keydown', (e) => {
      const tagName = (e.target && e.target.tagName) || '';
      const typing = /INPUT|TEXTAREA|SELECT/.test(tagName);
      if (e.key === 'Escape') {
        if (typing) { e.preventDefault(); e.stopPropagation(); e.target.blur(); return; }
        if (state.ctxMenu) { e.preventDefault(); e.stopPropagation(); closeCtxMenu(); return; }
        if (state.panelOpen) { e.preventDefault(); e.stopPropagation(); state.panelOpen = false; syncControls(); return; }
        if (state.focusMode) { e.preventDefault(); e.stopPropagation(); toggleFocus(); return; }
        if (state.query) { e.preventDefault(); e.stopPropagation(); setQuery(''); return; }
        return; // 交给笔记弹窗 Esc 关闭
      }
      if (typing) return;
      if (!state.network) return;
      const mod = e.ctrlKey || e.metaKey || e.altKey;
      if (mod) return;
      const key = e.key;
      if (key === '+' || key === '=') { e.preventDefault(); e.stopPropagation(); zoomBy(1.25); return; }
      if (key === '-' || key === '_') { e.preventDefault(); e.stopPropagation(); zoomBy(0.8); return; }
      if (key === '0' || key === 'f' || key === 'F') { e.preventDefault(); e.stopPropagation(); fitView(true); return; }
      if (key === 'l' || key === 'L') {
        e.preventDefault(); e.stopPropagation();
        (state.settings.mode === 'local' ? d.modeGlobal : d.modeLocal).click();
        return;
      }
      if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') {
        e.preventDefault(); e.stopPropagation();
        let pos;
        try { pos = state.network.getViewPosition(); } catch (err) { return; }
        const sc = state.scale || 1;
        const step = ((e.shiftKey ? 220 : 80) / sc);
        if (key === 'ArrowLeft') pos.x -= step;
        if (key === 'ArrowRight') pos.x += step;
        if (key === 'ArrowUp') pos.y -= step;
        if (key === 'ArrowDown') pos.y += step;
        try { state.network.moveTo({ position: pos, animation: false }); } catch (err) { /* 忽略 */ }
      }
    });
    d.panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); state.panelOpen = false; syncControls(); }
    });
    document.addEventListener('pointerdown', (e) => {
      if (!state.active) return;
      if (state.ctxMenu && !state.ctxMenu.contains(e.target)) closeCtxMenu();
      if (state.hoverId && !d.graph.contains(e.target)) clearHover();
    });
  }

  // ---------- 专注模式 / 时间流逝 / 导出 ----------
  function toggleFocus() {
    const root = state.root;
    const shell = root ? root.closest('.notes-shell') : null;
    state.focusMode = !state.focusMode;
    if (shell) shell.classList.toggle('ntgv-focus', state.focusMode);
    syncControls();
    scheduleFitAfterResize();
  }
  function exitFocus() {
    if (!state.focusMode) return;
    state.focusMode = false;
    const shell = state.root ? state.root.closest('.notes-shell') : null;
    if (shell) shell.classList.remove('ntgv-focus');
    syncControls();
  }
  function updateAnimButton() {
    const d = state.dom;
    if (!d || !d.anim) return;
    const label = d.anim.querySelector('span');
    if (label) label.textContent = state.timelapse.running ? '停止播放' : '时间流逝';
    updateToolbar();
  }
  function stopTimelapse(restore) {
    const tl = state.timelapse;
    if (tl.timer) { clearInterval(tl.timer); tl.timer = 0; }
    if (!tl.running) return;
    tl.running = false;
    if (restore && state.ds && state.modelVisible) {
      try {
        state.ds.nodes.update(state.modelVisible.nodes.map((n) => ({ id: n.id, hidden: false })));
        state.ds.edges.update(state.modelVisible.edges.map((e) => ({ id: e.id, hidden: false })));
      } catch (e) { /* 忽略 */ }
    }
    updateAnimButton();
    updateLegend();
  }
  function toggleTimelapse() {
    if (state.timelapse.running) { stopTimelapse(true); return; }
    if (!state.network || !state.modelVisible || !state.layoutReady) {
      toastMsg('等待布局完成后再播放时间流逝');
      return;
    }
    const nodes = state.modelVisible.nodes.slice();
    if (!nodes.length) return;
    clearHover();
    const edges = state.modelVisible.edges.slice();
    const timeOf = (n) => {
      if (n.created && n.created > 0) return n.created;
      return Number.MAX_SAFE_INTEGER;
    };
    nodes.sort((a, b) => timeOf(a) - timeOf(b));
    const edgeByEnd = new Map();
    const edgeMap = new Map();
    edges.forEach((e) => {
      edgeMap.set(e.id, e);
      if (!edgeByEnd.has(e.from)) edgeByEnd.set(e.from, []);
      if (!edgeByEnd.has(e.to)) edgeByEnd.set(e.to, []);
      edgeByEnd.get(e.from).push(e.id);
      edgeByEnd.get(e.to).push(e.id);
    });
    const tl = state.timelapse;
    tl.running = true;
    tl.order = nodes.map((n) => n.id);
    tl.edges = edges;
    tl.total = nodes.length;
    tl.done = 0;
    try {
      state.ds.nodes.update(nodes.map((n) => ({ id: n.id, hidden: true })));
      state.ds.edges.update(edges.map((e) => ({ id: e.id, hidden: true })));
    } catch (e) { /* 忽略 */ }
    updateAnimButton();
    updateLegend();
    const revealed = new Set();
    const revealedEdges = new Set();
    const batch = Math.max(1, Math.ceil(nodes.length / 70));
    tl.timer = setInterval(() => {
      if (!state.timelapse.running || !state.ds) { clearInterval(tl.timer); tl.timer = 0; return; }
      const next = tl.order.slice(tl.done, tl.done + batch);
      if (!next.length) {
        clearInterval(tl.timer); tl.timer = 0;
        tl.running = false;
        updateAnimButton(); updateLegend();
        toastMsg('时间流逝播放完成');
        return;
      }
      const nodeIds = [];
      const edgeIds = [];
      for (const id of next) {
        revealed.add(id);
        nodeIds.push(id);
        for (const eid of (edgeByEnd.get(id) || [])) {
          if (revealedEdges.has(eid)) continue;
          const e = edgeMap.get(eid);
          if (e && revealed.has(e.from) && revealed.has(e.to)) {
            revealedEdges.add(eid);
            edgeIds.push(eid);
          }
        }
      }
      try {
        if (nodeIds.length) state.ds.nodes.update(nodeIds.map((id) => ({ id, hidden: false })));
        if (edgeIds.length) state.ds.edges.update(edgeIds.map((id) => ({ id, hidden: false })));
      } catch (e) { /* 忽略 */ }
      tl.done = Math.min(tl.total, tl.done + next.length);
      updateLegend();
    }, 60);
  }
  function exportPng() {
    if (!state.dom) return;
    const list = $$('#ntgv-graph canvas', state.dom.graph).filter((c) => c.width && c.height);
    if (!list.length) { toastMsg('当前没有可导出的图谱', 'error'); return; }
    const w = Math.max.apply(null, list.map((c) => c.width));
    const h = Math.max.apply(null, list.map((c) => c.height));
    const out = document.createElement('canvas');
    out.width = w; out.height = h;
    const ctx = out.getContext('2d');
    const th = themeNow();
    ctx.fillStyle = th.graphBg;
    ctx.fillRect(0, 0, w, h);
    const dpr = window.devicePixelRatio || 1;
    const step = 22 * dpr;
    ctx.fillStyle = th.dot;
    for (let y = step / 2; y < h; y += step) {
      for (let x = step / 2; x < w; x += step) {
        ctx.beginPath();
        ctx.arc(x, y, Math.max(1, dpr), 0, Math.PI * 2);
        ctx.fill();
      }
    }
    list.forEach((c) => ctx.drawImage(c, 0, 0, c.width, c.height));
    const d = new Date();
    const stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') +
      '-' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
    const a = document.createElement('a');
    a.href = out.toDataURL('image/png');
    a.download = '笔记图谱-' + stamp + '.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    toastMsg('已导出图谱图片');
  }

  // ---------- 对外接口 ----------
  function open() {
    if (!state.inited) return;
    if (state.active) { scheduleFitAfterResize(); return; }
    state.active = true;
    state.current = state.ctx.current ? (state.ctx.current() || '') : '';
    state.localCenter = '';
    state.query = '';
    state.loading = true;
    state.loadError = '';
    if (state.dom) {
      state.dom.search.value = '';
      state.dom.searchClear.classList.add('hidden');
    }
    syncControls();
    updateToolbar();
    if (!state.model) showEmpty('loading');
    scheduleFitAfterResize();
    loadAndRender({ preserveView: true, fit: !state.view });
  }
  function close() {
    if (!state.active) return;
    if (!state.view) state.view = captureView();
    else state.view = captureView() || state.view;
    stopTimelapse(true);
    clearHover();
    closeCtxMenu();
    hideTip();
    exitFocus();
    state.active = false;
    state.panelOpen = false;
    destroyNetwork();
    if (state.dom) {
      state.dom.panel.classList.add('hidden');
      state.dom.settingsBtn.setAttribute('aria-expanded', 'false');
    }
  }
  function destroy() {
    close();
    clearTimeout(state.searchTimer); state.searchTimer = 0;
    clearTimeout(state.forceTimer); state.forceTimer = 0;
    clearTimeout(state.excludeTimer); state.excludeTimer = 0;
    state.view = null;
    state.data = null;
    state.model = null;
    state.modelVisible = null;
    state.current = '';
    state.localCenter = '';
    state.query = '';
    state.loadSeq++;
    if (state.dom) {
      state.dom.search.value = '';
      state.dom.searchClear.classList.add('hidden');
    }
  }
  function setCurrent(path) {
    state.current = path || '';
    if (!state.active || !state.network) return;
    if (state.settings.mode === 'local' && !state.localCenter) {
      rebuild({ fit: true });
      return;
    }
    applyStylesToNetwork();
  }

  window.NoteGraph = {
    init, open, close, destroy, setCurrent,
    refresh: () => loadAndRender({ preserveView: true }),
    toggleFocus: () => { if (state.active) toggleFocus(); },
    isActive: () => !!state.active,
  };
})();
