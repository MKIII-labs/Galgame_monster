// -*- coding: utf-8 -*-
/* 阅读器缩放与几何：zoom 为相对实际大小的倍数（100% = 96dpi 实际尺寸），原页/译页/版式共用；
   预览先同步页面宽度与图层 transform，再防抖重画清晰图，并按锚点恢复滚动位置。
   Phase 4B2b：按实例工厂创建（状态 / root 查询 / 回调都来自 ctx）。 */
(function () {
  'use strict';

  const RDR = window.RDReader;
  const ACTUAL_SCALE = 96 / 72, ZOOM_MIN = 0.25, ZOOM_MAX = 5;

  RDR.makeZoom = function (ctx) {
    const RD = ctx.rd, RENDER = ctx.render, TRENDER = ctx.transRender, prefs = ctx.prefs;
    const $ = ctx.$, callHook = ctx.callHook, pageSize = ctx.pageSize;

    function hideZoomMenu() { const z = $('.rd-zoommenu'); if (z) z.classList.add('hidden'); }
    function clampZoom(v) { const n = Number(v); return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, isFinite(n) ? n : 1)); }
    const pageCssWidthOf = (baseW) => Math.max(24, Math.round((Number(baseW) || 595) * ACTUAL_SCALE * RD.zoom));
    const currentScale = () => ACTUAL_SCALE * RD.zoom;

    /* 当前视图可用于适配的视口尺寸（扣左右留白）；版式对照取两栏较窄值 */
    function paneAvail() {
      const mode = RD.mode, left = $('.rd-left'), right = $('.rd-right');
      let lw = 0, lh = 0, rw = 0, rh = 0;
      if ((mode === 'pdf' || mode === 'page-dual') && left && left.clientWidth) {
        const pagesHost = $('.rd-pages');
        lw = Math.max(160, (pagesHost && pagesHost.clientWidth) || (left.clientWidth - 48));
        lh = Math.max(160, left.clientHeight - 48);
      }
      if ((mode === 'page' || mode === 'page-dual') && right && right.clientWidth) {
        rw = Math.max(160, right.clientWidth - 48);
        rh = Math.max(160, right.clientHeight - 48);
      }
      if (mode === 'page-dual' && lw && rw) return { w: Math.min(lw, rw), h: Math.min(lh, rh) };
      return mode === 'page' ? { w: rw, h: rh } : { w: lw, h: lh };
    }
    function fitZoom(kind) {
      const base = pageSize(1), avail = paneAvail();
      if (!avail.w || !avail.h) return RD.zoom || 1;
      const bw = Math.max(1, base.w * ACTUAL_SCALE), bh = Math.max(1, base.h * ACTUAL_SCALE);
      return kind === 'page' ? Math.min(avail.w / bw, avail.h / bh) : avail.w / bw;
    }

    /* 已渲染页在预览期间用 CSS transform 同步文本/批注/译文覆盖层，清晰图重画后再复位。 */
    function applyLayerScale(st, k) {
      const tf = Math.abs(k - 1) < 0.001 ? '' : 'scale(' + k + ')';
      [st.textEl, st.hlEl, st.anoEl, st.layer].forEach((el) => {
        if (!el) return;
        el.style.transformOrigin = '0 0';
        el.style.transform = tf;
      });
    }
    function applyBoxes(map) {
      Object.keys(map || {}).forEach((n) => {
        const st = map[n];
        if (!st) return;
        st.el.style.width = pageCssWidthOf(st.baseW) + 'px';
        if (!st.rendered) st.el.style.aspectRatio = (st.baseW || 595) + ' / ' + (st.baseH || 842);
        else applyLayerScale(st, st.scale ? currentScale() / st.scale : 1);
      });
    }
    const applyPageBoxes = () => { applyBoxes(RD.pages); applyBoxes(RD.tpages); };

    /* 以指针（或视口中心）为锚点：记录所在页与页内相对位置，缩放后滚回同一内容点。 */
    function paneAnchor(pane, sel, clientX, clientY) {
      if (!pane || !pane.clientWidth) return null;
      const pr = pane.getBoundingClientRect();
      let px = clientX == null ? pr.left + pr.width / 2 : clientX;
      let py = clientY == null ? pr.top + pr.height / 2 : clientY;
      if (px < pr.left || px > pr.right || py < pr.top || py > pr.bottom) {
        px = pr.left + pr.width / 2; py = pr.top + pr.height / 2;
      }
      let best = null, bestD = Infinity;
      pane.querySelectorAll(sel).forEach((el) => {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return;
        const cx = Math.max(r.left, Math.min(px, r.right)), cy = Math.max(r.top, Math.min(py, r.bottom));
        const d = Math.abs(cx - px) + Math.abs(cy - py);
        if (d < bestD) { bestD = d; best = { el, r }; }
      });
      if (!best) return null;
      return { pane, pageNo: best.el.dataset.page, fx: (px - best.r.left) / best.r.width, fy: (py - best.r.top) / best.r.height, ox: px - pr.left, oy: py - pr.top };
    }
    function captureZoomAnchor(point) {
      const mode = RD.mode, out = [];
      if (mode === 'pdf' || mode === 'page-dual') {
        const a = paneAnchor($('.rd-left'), '.rd-page', point && point.x, point && point.y);
        if (a) out.push(a);
      }
      if (mode === 'page' || mode === 'page-dual') {
        const b = paneAnchor($('.rd-right'), '.rd-tpage', point && point.x, point && point.y);
        if (b) out.push(b);
      }
      return out;
    }
    function restoreAnchors(list) {
      (list || []).forEach((a) => {
        if (!a || !a.pane) return;
        const el = a.pane.querySelector('[data-page="' + a.pageNo + '"]');
        if (!el) return;
        const r = el.getBoundingClientRect(), pr = a.pane.getBoundingClientRect();
        // .rd-left 开了 scroll-behavior:smooth，锚点必须立即到位。
        a.pane.scrollTo({
          left: Math.max(0, a.pane.scrollLeft + (r.left + a.fx * r.width) - (pr.left + a.ox)),
          top: Math.max(0, a.pane.scrollTop + (r.top + a.fy * r.height) - (pr.top + a.oy)),
          behavior: 'instant',
        });
      });
    }

    /* 缩放预览：宽度即时拉伸，防抖后按新比例重画清晰图 */
    let rerenderTimer = 0;
    function queueSharpRerender() {
      RENDER.gen++; TRENDER.gen++;
      clearTimeout(rerenderTimer);
      rerenderTimer = setTimeout(() => {
        if (!RD.pdf || RD.fileType !== 'pdf') return;
        const left = $('.rd-left');
        if (left && left.clientWidth && (RD.mode === 'pdf' || RD.mode === 'page-dual')) callHook('rerenderVisible');
        if (RD.mode === 'page' || RD.mode === 'page-dual') callHook('rerenderTransVisible');
      }, 140);
    }
    function commitZoom(anchors) {
      ctx.savePrefs(); ctx.applyPrefs(); applyPageBoxes(); restoreAnchors(anchors); queueSharpRerender();
    }
    function syncZoomToLayout() {
      if (RD.zoomMode === 'width' || RD.zoomMode === 'page') RD.zoom = fitZoom(RD.zoomMode);
      else RD.zoom = RD.zoomMode === 'actual' ? 1 : clampZoom(RD.zoom);
      ctx.applyPrefs(); applyPageBoxes();
    }
    function setZoom(v, opts) {
      const z = clampZoom(v);
      if (Math.abs(z - RD.zoom) < 0.0005) return;
      const anchors = captureZoomAnchor(opts);
      RD.zoom = z; RD.zoomMode = 'custom';
      prefs.zoomMode = 'custom'; prefs.zoom = z;
      commitZoom(anchors);
    }
    function setZoomMode(mode, opts) {
      if (['width', 'page', 'actual'].indexOf(mode) < 0) mode = 'actual';
      const anchors = captureZoomAnchor(opts);
      RD.zoomMode = mode; RD.zoom = mode === 'actual' ? 1 : fitZoom(mode);
      prefs.zoomMode = mode;
      commitZoom(anchors);
      hideZoomMenu();
    }
    const zoomStep = (dir, opts) => setZoom(RD.zoom * (dir > 0 ? 1.15 : 1 / 1.15), opts);

    return {
      ACTUAL_SCALE, clampZoom, pageCssWidthOf, currentScale, fitZoom, applyLayerScale, applyPageBoxes,
      captureZoomAnchor, restoreAnchors, syncZoomToLayout, setZoom, setZoomMode, zoomStep, hideZoomMenu,
    };
  };
})();
