// -*- coding: utf-8 -*-
/* 阅读器左侧缩略图（懒加载 + LRU 60）；Phase 4B2b 按实例工厂创建。 */
(function () {
  'use strict';

  const RDR = window.RDReader;

  RDR.makeThumbs = function (ctx) {
    const RD = ctx.rd, THUMB = ctx.thumb, $ = ctx.$, callHook = ctx.callHook, pageSize = ctx.pageSize;

    function toggleThumbs(force) {
      const box = $('.rd-thumbs');
      if (!box) return;
      const show = typeof force === 'boolean' ? force : box.classList.contains('hidden');
      if (show) callHook('showNav', 'thumbs');
      else if (RD.nav === 'thumbs') callHook('showNav', 'toc');
    }
    function buildThumbs() {
      const inner = $('.rd-thumbs-inner');
      if (!inner || !RD.doc) return;
      const n = RD.doc.parsed_pages || 0;
      const key = (RD.doc.key || RD.rel) + ':' + n;
      if (inner.dataset.doc === key) return;
      inner.dataset.doc = key;
      inner.innerHTML = '';
      const frag = document.createDocumentFragment();
      for (let i = 1; i <= n; i++) {
        const size = pageSize(i), el = document.createElement('div');
        el.className = 'rd-thumb';
        el.dataset.page = String(i);
        el.style.aspectRatio = size.w + ' / ' + size.h;
        el.title = '第 ' + i + ' 页';
        el.onclick = function () { callHook('goPage', Number(this.dataset.page)); };
        frag.appendChild(el);
      }
      inner.appendChild(frag);
      if (THUMB.observer) THUMB.observer.disconnect();
      THUMB.observer = new IntersectionObserver((entries) => {
        entries.forEach((en) => { if (en.isIntersecting) renderThumb(Number(en.target.dataset.page)); });
      }, { root: inner.parentElement, rootMargin: '300px 0px' });
      Array.from(inner.children).forEach((el) => THUMB.observer.observe(el));
    }
    async function renderThumb(no) {
      if (!RD.pdf) return;
      const el = $('.rd-thumb[data-page="' + no + '"]');
      if (!el || el.dataset.done === '1') return;
      el.dataset.done = '1';
      try {
        const page = await RD.pdf.getPage(no);
        const vp1 = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: 104 / vp1.width });
        const cv = document.createElement('canvas');
        cv.width = Math.ceil(vp.width);
        cv.height = Math.ceil(vp.height);
        await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
        el.innerHTML = '';
        el.appendChild(cv);
        RD.thumbs[no] = cv;
        RD.thumbOrder.push(no);
        while (RD.thumbOrder.length > 60) {
          const old = RD.thumbOrder.shift(), oc = RD.thumbs[old];
          delete RD.thumbs[old];
          if (oc) { try { oc.width = 0; oc.height = 0; } catch (e) { /* 忽略 */ } }
          const oe = $('.rd-thumb[data-page="' + old + '"]');
          if (oe) { oe.innerHTML = ''; oe.dataset.done = ''; }
        }
      } catch (e) { el.dataset.done = ''; /* 失败允许重试 */ }
    }
    function markThumbActive(scroll) {
      const inner = $('.rd-thumbs-inner');
      if (!inner) return;
      const box = inner.parentElement;
      if (!box || box.classList.contains('hidden')) return;
      inner.querySelectorAll('.rd-thumb').forEach((el) => el.classList.toggle('on', Number(el.dataset.page) === RD.cur));
      if (scroll) { const cur = inner.querySelector('.rd-thumb.on'); if (cur) cur.scrollIntoView({ block: 'nearest' }); }
    }

    return { toggleThumbs, buildThumbs, markThumbActive };
  };
})();
