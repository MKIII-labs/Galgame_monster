// -*- coding: utf-8 -*-
/* 阅读器全文查找（左导航「搜索」面板）；Phase 4B2b 按实例工厂创建。 */
(function () {
  'use strict';

  const RDR = window.RDReader;

  function esc(s) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  RDR.makeFind = function (ctx) {
    const RD = ctx.rd, FIND = ctx.find, $ = ctx.$, callHook = ctx.callHook, sessionId = ctx.sessionId;

    function toggleFind(force) {
      const box = $('.rd-find');
      if (!box) return;
      const show = typeof force === 'boolean' ? force : box.classList.contains('hidden');
      if (show) callHook('showNav', 'find');
      else {
        if (RD.nav === 'find') callHook('showNav', 'toc');
        callHook('clearLive');
      }
    }
    function findSchedule() { clearTimeout(FIND.timer); FIND.timer = setTimeout(findRun, 200); }
    async function findRun() {
      const inp = $('.rd-find-input');
      if (!inp || !RD.doc) return;
      const q = inp.value.trim();
      const rel = RD.rel;
      const seq = (FIND.seq || 0) + 1;
      FIND.seq = seq;
      FIND.q = q; FIND.items = []; FIND.idx = -1; FIND.total = 0;
      if (!q) { renderFindList(); return; }
      let r = null;
      try { r = await api('/api/reader/search', { session_id: sessionId(), path: rel, q }); } catch (e) { r = null; }
      // 过期响应（输入已变 / 文档已换 / 面板已关）直接丢弃，避免旧结果覆盖新查询并乱跳页
      if (seq !== FIND.seq || RD.rel !== rel) return;
      const inpNow = $('.rd-find-input');
      if (!inpNow || inpNow.value.trim() !== q) return;
      if (!r || !r.ok) { renderFindList('查找失败'); return; }
      FIND.items = r.items || [];
      FIND.total = r.total || FIND.items.length;
      FIND.idx = FIND.items.length ? 0 : -1;
      renderFindList();
      if (FIND.items.length) findGoto(0);
    }
    function renderFindList(err) {
      const box = $('.rd-find');
      if (!box) return;
      const stat = $('.rd-find-stat', box);
      if (stat) {
        if (err) stat.textContent = err;
        else if (!FIND.q) stat.textContent = '';
        else if (!FIND.items.length) stat.textContent = '无结果';
        else stat.textContent = (FIND.idx + 1) + '/' + FIND.items.length;
      }
      const list = $('.rd-find-list', box);
      if (list) {
        list.innerHTML = FIND.items.map((it, i) => '<div class="rd-find-row' + (i === FIND.idx ? ' on' : '') + '" data-find-i="' + i + '"><span class="rd-find-p">p.' + it.page + '</span><span class="rd-find-s">' + esc(it.snippet || it.quote || '') + '</span></div>').join('');
      }
      const oldMore = $('.rd-find-more', box);
      if (FIND.total > FIND.items.length && list) {
        const d = oldMore || document.createElement('div');
        d.className = 'rd-find-more';
        d.textContent = '仅显示前 ' + FIND.items.length + ' 条（共 ' + FIND.total + ' 处）';
        if (!oldMore) list.parentNode.insertBefore(d, list.nextSibling);
      } else if (oldMore) {
        oldMore.remove();
      }
    }
    function findStep(dir) {
      if (!FIND.items.length) { findSchedule(); return; }
      findGoto((FIND.idx + dir + FIND.items.length) % FIND.items.length);
    }
    function findGoto(i) {
      const it = FIND.items[i];
      if (!it) return;
      FIND.idx = i;
      renderFindList();
      callHook('goPage', it.page);
      callHook('liveFromBlock', it.page, it.block_id, it.quote);
    }

    return { toggleFind, findSchedule, findStep, findRun };
  };
})();
