// -*- coding: utf-8 -*-
/* 版式译页 v2：把译文按「原段落行数 / 行距」填回原页。
   对外 window.RDTransPage：render / fit / wrap / coverPieces / normalize / sanitize / targetRows / sizeBand / bleedRect。 */
(function (global) {
  'use strict';

  const LINE_MIN = 1.05, LINE_MAX = 1.9, FONT_MIN = 4.2;
  const COVER_BLEED = 1.1, SEAM_PAD = 0.25, BODY_MIN_RATIO = 0.9, BODY_MAX_RATIO = 1.06;
  const DEFAULT_STACK = '"MiSans", "Microsoft YaHei", "PingFang SC", sans-serif';
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  /* ---------------- 译文清洗 ---------------- */
  function sanitize(text, math) {
    let s = String(text || '');
    if (s.indexOf('⟦') < 0) return s;
    s = s.replace(/⟦(F\d+)⟧/g, (m, k) => (math && math[k]) ? m : ''); // 模型凭空造的占位符直接丢掉
    return s.replace(/[ \t]{2,}/g, ' ').trim();
  }
  function normalize(text, b) {
    let s = sanitize(text, (b || {}).math);
    if (!s) return '';
    if (b && b.kind === 'heading') {
      // 旧译文里编号常被模型当成公式吃掉：从原文开头补回来
      const m = /^(\d+(?:\.\d+)*\.?)\s+/.exec(String(b.text || ''));
      if (m) {
        const num = m[1];
        const re = new RegExp('^' + num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:\\s|$)');
        if (!re.test(s)) s = (num + ' ' + s.replace(/^\s+/, '')).trim();
      }
    }
    return s;
  }

  /* ---------------- 文字测量与折行 ---------------- */
  function makeMeasurer(stack) {
    const ctx = document.createElement('canvas').getContext('2d'), cache = {};
    return (text, px) => {
      const key = px.toFixed(2) + '|' + text, hit = cache[key];
      if (hit !== undefined) return hit;
      ctx.font = px.toFixed(2) + 'px ' + stack;
      const w = ctx.measureText(text).width;
      if (text.length <= 24) cache[key] = w; // 只缓存常用片段，避免长文撑大内存
      return w;
    };
  }
  function isCJK(ch) {
    const c = ch.charCodeAt(0);
    return (c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef) || (c >= 0x3000 && c <= 0x303f);
  }
  const isWordChar = (ch) => /[A-Za-z0-9@._\-\/+%'’]/.test(ch);

  /* 贪心折行：中文按字、英文按词；返回 [{text, w}]。 */
  function wrapDetailed(text, width, px, measure) {
    const out = [];
    let line = '', lineW = 0, i = 0;
    const n = text.length, push = () => { out.push({ text: line, w: lineW }); line = ''; lineW = 0; };
    while (i < n) {
      const ch = text[i];
      if (ch === '\n') { push(); i += 1; continue; }
      let unit, step;
      if (/\s/.test(ch)) {
        let j = i + 1;
        while (j < n && /\s/.test(text[j])) j += 1;
        unit = ' '; step = j - i;
      } else if (isWordChar(ch) && !isCJK(ch)) {
        let k = i + 1;
        while (k < n && isWordChar(text[k]) && !isCJK(text[k])) k += 1;
        unit = text.slice(i, k); step = k - i;
      } else { unit = ch; step = 1; }
      const uw = measure(unit, px);
      if (lineW + uw > width && line) {
        if (unit === ' ') { i += step; push(); continue; } // 行尾空格直接丢掉
        push(); line = unit; lineW = uw;
      } else { line += unit; lineW += uw; }
      i += step;
    }
    if (line) push();
    return out;
  }
  const wrap = (text, width, px, measure) => wrapDetailed(text, width, px, measure).map((x) => x.text);

  /* ---------------- 字号 / 行距 ---------------- */
  /* 目标：行数尽量等于原段行数；行距撑满原框，放不下时先压行距、再降字号。返回 px。 */
  function fit(text, boxW, boxH, targetLines, basePx, minPx, maxPx, measure) {
    const inner = Math.max(6, boxW - 2), target = Math.max(1, Number(targetLines) || 1);
    const minF = Math.max(FONT_MIN, Number(minPx) || FONT_MIN);
    let maxF = Math.max(Number(maxPx) || minF, minF);
    // 字号不能大到把「原段行数」挤掉：原段行距 = boxH / target，行距至少 1.05×字号。
    const cap = boxH / (target * LINE_MIN);
    maxF = cap >= minF ? Math.min(maxF, cap) : minF;
    const count = (f) => wrapDetailed(text, inner, f, measure).length;
    let best = maxF, lines = count(best);
    if (lines > target) {
      let lo = minF, hi = maxF;
      for (let i = 0; i < 10; i++) {
        const mid = (lo + hi) / 2, c = count(mid);
        if (c <= target) { lo = mid; best = mid; lines = c; } else hi = mid;
      }
      if (count(minF) > target) { best = minF; lines = count(minF); }
    }
    let lh = clamp(boxH / Math.max(lines, target), best * LINE_MIN, best * LINE_MAX);
    for (let k = 0; k < 4 && lines * lh > boxH + 0.75 && best > minF; k++) {
      best = Math.max(minF, best * 0.93);
      lines = count(best);
      lh = clamp(boxH / Math.max(lines, target), best * LINE_MIN, best * LINE_MAX);
    }
    return { fontSize: +best.toFixed(2), lineHeight: +lh.toFixed(2), lines, overflow: lines * lh > boxH + 0.75 };
  }

  /* ---------------- 行数 / 字号基准 / 遮盖外扩 ---------------- */
  /* 修正「段数 ≠ 行数」：段高 / 行数 < 字高 × 1.6 → 用字高 × 2.2 重估行数。 */
  function targetRows(block, rect) {
    const n = Math.max(1, Number((block || {}).lines) || 1);
    const h = rect ? (rect[3] - rect[1]) : 0, glyph = Number((block || {}).size) || 0;
    if (n > 1 && h > 0 && glyph > 0 && h / n < glyph * 1.6) return Math.max(1, Math.round(h / (glyph * 2.2)));
    return n;
  }
  /* 字号区间：正文向页正文基准字号收拢，标题更大，图注更小；docPx=0 退回逐块估算。 */
  function sizeBand(docPx, block, target) {
    if (!docPx) return null;
    const b = block || {};
    if (b.kind === 'heading') return { min: docPx * 1.12, max: docPx * 1.9 };
    if (b.role === 'caption') return { min: docPx * 0.72, max: docPx };
    if ((Number(target) || 1) >= 2) return { min: docPx * BODY_MIN_RATIO, max: docPx * BODY_MAX_RATIO };
    return { min: docPx * 0.8, max: docPx * BODY_MAX_RATIO };
  }
  /* 遮盖向外扩，但每个方向都不越过相邻块（只吃空隙）。 */
  function bleedRect(rect, pageRects) {
    let bt = COVER_BLEED, bb = COVER_BLEED, bl = COVER_BLEED, br = COVER_BLEED;
    (pageRects || []).forEach((r) => {
      if (!r || r.length !== 4) return;
      if (Math.min(rect[2], r[2]) - Math.max(rect[0], r[0]) > 1) {
        if (r[3] <= rect[1] + 0.5) bt = Math.min(bt, Math.max(0, rect[1] - r[3] - 0.25));
        else if (r[1] >= rect[3] - 0.5) bb = Math.min(bb, Math.max(0, r[1] - rect[3] - 0.25));
      }
      if (Math.min(rect[3], r[3]) - Math.max(rect[1], r[1]) > 1) {
        if (r[2] <= rect[0] + 0.5) bl = Math.min(bl, Math.max(0, rect[0] - r[2] - 0.25));
        else if (r[0] >= rect[2] - 0.5) br = Math.min(br, Math.max(0, r[0] - rect[2] - 0.25));
      }
    });
    return [rect[0] - bl, rect[1] - bt, rect[2] + br, rect[3] + bb];
  }

  /* ---------------- 遮盖与取色 ---------------- */
  const overlap = (a, b) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > 0.5 && Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > 0.5;
  /* 原文遮盖 = 段落矩形 -（公式 / 表格 / 图片矩形）。 */
  function coverPieces(rect, obstacles) {
    let pieces = [rect.slice()];
    (obstacles || []).forEach((o) => {
      const next = [];
      pieces.forEach((p) => {
        if (!overlap(p, o)) { next.push(p); return; }
        if (o[1] > p[1]) next.push([p[0], p[1], p[2], Math.min(o[1], p[3])]);
        if (o[3] < p[3]) next.push([p[0], Math.max(o[3], p[1]), p[2], p[3]]);
        const top = Math.max(p[1], o[1]), bot = Math.min(p[3], o[3]);
        if (o[0] > p[0] && bot > top) next.push([p[0], top, Math.min(o[0], p[2]), bot]);
        if (o[2] < p[2] && bot > top) next.push([Math.max(o[2], p[0]), top, p[2], bot]);
      });
      pieces = next.filter((p) => p[2] - p[0] > 0.5 && p[3] - p[1] > 0.5);
    });
    return pieces;
  }
  /* 取段落四角最亮的像素当底色。 */
  function sampleColor(cv, rect, pw, ph) {
    try {
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      const sx = clamp(Math.floor((rect[0] + 1) / pw * cv.width), 0, cv.width - 1);
      const sy = clamp(Math.floor((rect[1] + 1) / ph * cv.height), 0, cv.height - 1);
      const ex = clamp(Math.ceil((rect[2] - 1) / pw * cv.width), 0, cv.width - 1);
      const ey = clamp(Math.ceil((rect[3] - 1) / ph * cv.height), 0, cv.height - 1);
      let best = null, lum = -1;
      for (const [x, y] of [[sx, sy], [ex, sy], [sx, ey], [ex, ey]]) {
        const d = ctx.getImageData(x, y, 1, 1).data, l = d[0] + d[1] + d[2];
        if (l > lum) { lum = l; best = d; }
      }
      if (best) return 'rgb(' + best[0] + ',' + best[1] + ',' + best[2] + ')';
    } catch (e) { /* 像素读不到就用白底 */ }
    return '#fff';
  }
  /* 允许向下扩展的边界：同页、横向有重叠、起点在当前块下方 */
  function bottomLimit(rect, pageRects) {
    let limit = 1e9;
    (pageRects || []).forEach((r) => {
      if (!r || r.length !== 4) return;
      if (Math.min(rect[2], r[2]) - Math.max(rect[0], r[0]) <= 1) return;
      if (r[1] >= rect[3] - 0.5 && r[1] < limit) limit = r[1];
    });
    return limit;
  }
  function overlapArea(a, b) {
    const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
    return w > 0 && h > 0 ? w * h : 0;
  }

  /* ---------------- DOM 渲染 ---------------- */
  const pct = (v, total) => (v / Math.max(1, total) * 100) + '%';
  function applyFont(el, lay) {
    el.style.fontSize = lay.fontSize.toFixed(2) + 'px';
    el.style.lineHeight = lay.lineHeight.toFixed(2) + 'px';
  }
  function render(layer, opts) {
    if (!layer) return;
    layer.innerHTML = '';
    const o = opts || {}, items = o.items || [], size = o.size || { w: 595, h: 842 }, cv = o.canvas;
    const pxW = (cv && cv.clientWidth) || layer.clientWidth || 1;
    // 版面还没布局：先不画，等 resize/切模式后重排
    if (pxW < 50) return {};
    const scale = pxW / Math.max(1, size.w), measure = makeMeasurer(o.fontStack || DEFAULT_STACK);
    const obstacles = o.obstacles || [], pageRects = o.pageRects || obstacles, docLead = Number(o.bodyLead) || 0;
    const made = [], els = {};
    items.forEach((it) => {
      const b = it.block, rect = it.rect;
      if (!b || !rect || rect.length !== 4) return;
      const coverRect = (it.cover && it.cover.length === 4) ? it.cover : rect;
      const bw = rect[2] - rect[0], bh = rect[3] - rect[1];
      if (bw < 12 || bh < 5) return; // 图内小标签/竖排碎片
      let solidArea = 0;
      obstacles.forEach((ob) => { solidArea += overlapArea(rect, ob); });
      if (solidArea > bw * bh * 0.5) return; // 与公式/表格/图片大面积重叠
      const text = normalize(it.text, b);
      if (!text || text === String(b.text || '').trim()) return;
      const box = document.createElement('div');
      box.className = 'rd-tblock';
      box.dataset.id = b.id;
      box.dataset.kind = b.kind || 'text';
      if (b.role) box.dataset.role = b.role;
      box.style.left = pct(rect[0], size.w); box.style.top = pct(rect[1], size.h);
      box.style.width = pct(bw, size.w); box.style.height = pct(bh, size.h);
      // 遮盖向外扩 + 同色重叠消亚像素接缝
      const coverArea = bleedRect(coverRect, pageRects);
      coverPieces(coverArea, obstacles).forEach((p) => {
        const cover = document.createElement('div');
        cover.className = 'rd-tcover';
        cover.style.left = ((p[0] - rect[0]) * scale - SEAM_PAD) + 'px';
        cover.style.top = ((p[1] - rect[1]) * scale - SEAM_PAD) + 'px';
        cover.style.width = ((p[2] - p[0]) * scale + SEAM_PAD * 2) + 'px';
        cover.style.height = ((p[3] - p[1]) * scale + SEAM_PAD * 2) + 'px';
        let sp = [Math.max(p[0], rect[0]), Math.max(p[1], rect[1]), Math.min(p[2], rect[2]), Math.min(p[3], rect[3])];
        if (sp[2] <= sp[0] || sp[3] <= sp[1]) sp = p;
        cover.style.background = sampleColor(cv, sp, size.w, size.h);
        box.appendChild(cover);
      });
      const t = document.createElement('div');
      t.className = 'rd-ttext';
      t.innerHTML = o.formatInline ? o.formatInline(text, b.math || {}) : escapeHtml(text);
      if (b.kind === 'heading') {
        t.style.fontWeight = '700';
        if ((b.level || 2) <= 1) t.style.textAlign = 'center';
      }
      box.appendChild(t);
      box.title = '点击可切换显示原文';
      box.onclick = function () {
        const sel = global.getSelection && global.getSelection();
        if (sel && !sel.isCollapsed) return; // 正在划词，不要误触
        this.dataset.orig = this.dataset.orig === '1' ? '0' : '1';
      };
      layer.appendChild(box);
      els[b.id] = box;
      // 量宽时占位符换成公式源码，否则会把行算得太宽
      const meas = text.replace(/⟦(F\d+)⟧/g, (m, k) => (b.math && b.math[k]) || '');
      made.push({ box, textEl: t, block: b, rect, raw: meas });
    });
    global.requestAnimationFrame(() => {
      made.forEach((m) => layoutOne(m, scale, size, measure, pageRects, docLead));
      if (typeof o.onReady === 'function') {
        try { o.onReady(els); } catch (e) { /* 批注渲染失败不影响正文 */ }
      }
    });
    return els;
  }

  function layoutOne(m, scale, size, measure, pageRects, docLead) {
    const b = m.block, rect = m.rect, target = targetRows(b, rect);
    const leadPt = (rect[3] - rect[1]) / Math.max(1, target);
    // 单行块没有行距可用：字高 × 经验倍数
    const mult = b.kind === 'heading' ? 2.2 : 1.85;
    const ownPx = Math.max(leadPt / 1.15, (Number(b.size) || 10) * mult) * scale;
    const docPx = docLead > 0 ? (docLead / 1.15) * scale : 0, band = sizeBand(docPx, b, target);
    const basePx = band ? clamp(ownPx, band.min, band.max) : ownPx;
    const maxPx = basePx * (b.kind === 'heading' ? 1.04 : 1.03);
    const minPx = Math.max(FONT_MIN, basePx * (b.kind === 'heading' ? 0.92 : 0.9));
    const boxW = m.box.clientWidth || (rect[2] - rect[0]) * scale;
    let boxH = m.box.clientHeight || (rect[3] - rect[1]) * scale;
    // 单行块的矩形只含字形墨迹高度：向下借一点空隙到下一个块
    if (target <= 1) {
      const want = basePx * 1.22;
      if (boxH < want) {
        const lim0 = bottomLimit(rect, pageRects), avail = lim0 < 1e9 ? (lim0 - rect[1]) * scale : want;
        boxH = Math.max(boxH, Math.min(want, avail));
        m.box.style.height = pct(boxH / scale, size.h);
      }
    }
    const plain = m.raw || '';
    let lay = fit(plain, boxW, boxH, target, basePx, minPx, maxPx, measure), grew = false;
    if (lay.overflow) {
      // 向下扩展到下一个块之前，再算一次
      const limit = bottomLimit(rect, pageRects);
      if (limit > rect[3] + 1 && limit < 1e9) {
        const newH = (limit - rect[1]) * scale, lead = boxH / Math.max(1, target);
        const t2 = Math.max(target, Math.round(newH / Math.max(1, lead)));
        const lay2 = fit(plain, boxW, newH, t2, basePx, minPx, maxPx, measure);
        if (!lay2.overflow) { m.box.style.height = pct(limit - rect[1], size.h); boxH = newH; lay = lay2; grew = true; }
      }
    }
    applyFont(m.textEl, lay);
    const over = () => m.textEl.scrollHeight > boxH + 1 || m.textEl.scrollWidth > m.textEl.clientWidth + 1;
    let guard = 0;
    // 最多再缩 2 档（≈0.88）；放不下就标 overflow，而不是把同页字号拉出断层。
    while (over() && guard < 2) {
      guard += 1;
      lay.fontSize = Math.max(FONT_MIN, lay.fontSize * 0.94);
      lay.lineHeight = Math.max(lay.fontSize * LINE_MIN, Math.min(lay.lineHeight * 0.97, lay.fontSize * LINE_MAX));
      applyFont(m.textEl, lay);
    }
    // 亚像素取整（≤2px）不算真溢出
    if (over() && (m.textEl.scrollHeight > boxH + 2 || m.textEl.scrollWidth > m.textEl.clientWidth + 2)) {
      m.box.dataset.overflow = '1';
      m.box.title = '译文比原文字框长，已按最小字号显示；可放大页面或切到「双语」阅读流看完整译文';
    }
    if (grew) m.box.dataset.expanded = '1';
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  global.RDTransPage = { render, fit, wrap, coverPieces, normalize, sanitize, targetRows, sizeBand, bleedRect };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.RDTransPage;
})(typeof window !== 'undefined' ? window : globalThis);
