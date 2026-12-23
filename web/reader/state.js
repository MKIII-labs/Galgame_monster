// -*- coding: utf-8 -*-
/* 阅读器共享状态（ReaderState）：按分组创建实例状态 + 阅读偏好读写 + 公共小工具（$ / toast / apiCall / callHook）。
   Phase 4B2b：RD / 渲染队列 / 选区 / 查找 / 缩略图不再全局单例，每个阅读器实例各持一份。 */
(function () {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  function toast(msg, type) { if (typeof window.toast === 'function') window.toast(msg, type); }
  function apiCall(url, body) {
    if (typeof window.api === 'function') return window.api(url, body);
    return fetch(url, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body || {}),
    }).then((r) => r.json());
  }
  function callHook(name, a, b, c) {
    const fn = window.RDReader && window.RDReader.hooks && window.RDReader.hooks[name];
    return typeof fn === 'function' ? fn(a, b, c) : undefined;
  }

  function createState(root, gid) {
    const RD = {
      doc: null, rel: '', pdf: null, pdfjs: null,
      pages: {}, tpages: {}, blockEls: {}, blockById: {}, tblockEls: {}, crops: {},
      cur: 1, zoom: 1, zoomMode: 'actual', mode: 'pdf', fileType: 'pdf', transOn: false,
      job: null, stream: null, streaming: false,
      pending: new Set(), requested: new Set(),
      totalBlocks: 0, doneBlocks: 0, skipped: 0, translations: {}, docMeta: null,
      live: { on: false, page: 0, blockId: '', quote: '', rects: [] },
      thumbs: {}, thumbOrder: [], thumbsOn: false, history: [], leftRaf: 0,
      root: root || null, gid: gid || 'left',
    };
    // 原页 / 译页渲染队列（缩放、切模式时整代作废）
    const RENDER = { queue: [], active: 0, max: 2, gen: 0, timer: 0 };
    const TRENDER = { queue: [], running: 0, gen: 0, timers: {} };
    const sel = { text: '', ctx: '', blockId: '', side: 'src', page: 0, question: '', answer: '' };
    const FIND = { q: '', items: [], idx: -1, timer: 0 };
    const THUMB = { observer: null };
    return { rd: RD, render: RENDER, transRender: TRENDER, sel, find: FIND, thumb: THUMB };
  }

  const PREFS_KEY = 'rd_prefs_v2', PREFS_VER = 3; // v3：默认缩放 100%（实际大小）
  const prefs = { v: PREFS_VER, fs: 16, lh: 1.85, left: true, formula: true, zoomMode: 'actual', zoom: 1 };

  function loadPrefs() {
    try {
      const v = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      if (v && typeof v === 'object') {
        if (v.fs) prefs.fs = Math.max(13, Math.min(24, Number(v.fs) || 16));
        if (v.lh) prefs.lh = Math.max(1.4, Math.min(2.4, Number(v.lh) || 1.85));
        prefs.left = v.left !== false;
        prefs.formula = v.formula !== false;
        // 旧版保存的缩放多半是旧默认「适合宽度」，只沿用 v3 之后用户主动设过的缩放。
        if (Number(v.v) >= PREFS_VER) {
          if (['width', 'page', 'actual', 'custom'].indexOf(v.zoomMode) >= 0) prefs.zoomMode = v.zoomMode;
          if (Number.isFinite(Number(v.zoom))) prefs.zoom = Math.max(0.25, Math.min(5, Number(v.zoom)));
        }
      }
    } catch (e) { /* 忽略 */ }
  }
  function savePrefs() {
    try { prefs.v = PREFS_VER; localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) { /* 忽略 */ }
  }
  /* 把共享偏好应用到某个实例的根节点 / 状态（不传 RD 时仅按 100% 显示缩放文案）。 */
  function applyPrefs(root, RD) {
    root = root || document.getElementById('rd-root');
    if (!root) return;
    const zoom = RD && Number.isFinite(Number(RD.zoom)) ? Number(RD.zoom) : 1;
    // 「跟随全局」只影响正文显示，不改写用户自己的 Aa 偏好。
    const follow = !!(typeof state !== 'undefined' && state.config && state.config.reader_follow_global_font);
    let fs = prefs.fs, lh = prefs.lh;
    if (follow) {
      const fsScale = Number(state.config.ui_font_scale) || 1, lhScale = Number(state.config.ui_line_scale) || 1;
      fs = Math.max(13, Math.min(24, Math.round(16 * fsScale)));
      lh = Math.max(1.4, Math.min(2.4, Math.round(1.85 * lhScale * 100) / 100));
    }
    root.style.setProperty('--rd-fs', fs + 'px');
    root.style.setProperty('--rd-lh', String(lh));
    root.classList.toggle('rd-no-left', !prefs.left);
    // 顶栏可能被 ideSyncSurface 搬进本组 tabsbar：控件查询同时看实例根与自己的 .rd-bar
    const bar = root._rdBar || root.querySelector('.rd-bar')
      || (root.dataset.rdGid ? document.querySelector('.rd-bar[data-rd-gid="' + root.dataset.rdGid + '"]') : null);
    const q = (sel) => $(sel, root) || (bar ? $(sel, bar) : null);
    const fsEl = q('.rd-fs-val');
    if (fsEl) fsEl.textContent = follow ? (fs + '·跟') : String(prefs.fs);
    const zoomPct = Math.round(zoom * 100) + '%';
    const pzEl = q('.rd-pz-val');
    if (pzEl) pzEl.textContent = zoomPct;
    const zlabel = q('.rd-zlabel');
    if (zlabel) zlabel.textContent = zoomPct;
    const zinput = q('.rd-zoominput');
    if (zinput && document.activeElement !== zinput) zinput.value = String(Math.round(zoom * 100));
    const lbtn = q('.rd-left-toggle');
    if (lbtn) lbtn.textContent = prefs.left ? '隐藏' : '显示';
    const ft = q('.rd-formula-toggle');
    if (ft) ft.textContent = prefs.formula ? '开' : '关';
    const scopeEls = (sel) => Array.from(root.querySelectorAll(sel))
      .concat(bar && !root.contains(bar) ? Array.from(bar.querySelectorAll(sel)) : []);
    scopeEls('[data-zm]').forEach((b) => b.classList.toggle('on', RD ? b.dataset.zm === RD.zoomMode : false));
    scopeEls('[data-zset]').forEach((b) => b.classList.toggle('on', Math.abs(zoom - Number(b.dataset.zset)) < 0.006));
  }
  function bumpText(delta) {
    prefs.fs = Math.max(13, Math.min(24, prefs.fs + delta));
    savePrefs();
    if (window.Reader && typeof window.Reader.applyPrefs === 'function') window.Reader.applyPrefs();
  }
  function sessionId() {
    // state 是 core.js 里的顶层 const：按变量名直接读，不能写 window.state。
    try { return (state.sessions && state.sessions.current) || ''; } catch (e) { return ''; }
  }
  const rdAuthHeaders = () => authHeaders({ 'Content-Type': 'application/json' });
  function pageSize(n, RD) {
    const doc = RD ? RD.doc : null;
    const s = (doc && doc.sizes && doc.sizes[n - 1]) || [595, 842];
    return { w: s[0], h: s[1] };
  }

  window.RDReader = {
    createState,
    hooks: {},
    prefs, loadPrefs, savePrefs, applyPrefs, bumpText,
    $, toast, apiCall, callHook, sessionId, rdAuthHeaders, pageSize,
  };
})();
