/* ============================================================
   全局检索工具（UX-02）
   ------------------------------------------------------------
   命令中心、设置搜索、会话搜索、IDE 快速打开共用的匹配与高亮实现：
   - fuzzyScoreLower / fuzzyScore：子序列模糊打分（IDE 快速打开沿用同款行为）
   - match(text, query)：返回 { score, hits }，hits 为命中字符下标（用于关键词高亮）
   - highlightHtml / markKeywords：转义后高亮，禁止把未转义文本直接拼进 innerHTML
   ============================================================ */
'use strict';
window.gmSearch = (function () {
  function fuzzyScoreLower(t, q) {
    const text = String(t == null ? '' : t);
    const qq = String(q == null ? '' : q);
    if (!qq) return 0;
    let ti = 0;
    let score = 0;
    let streak = 0;
    for (let qi = 0; qi < qq.length; qi += 1) {
      const idx = text.indexOf(qq[qi], ti);
      if (idx < 0) return -1;
      if (idx === ti) { streak += 1; score += 8 + streak * 4; }
      else { streak = 0; score += Math.max(1, 6 - (idx - ti)); }
      if (idx === 0 || text[idx - 1] === '/' || text[idx - 1] === '_' || text[idx - 1] === '-') score += 6;
      ti = idx + 1;
    }
    const base = text.split('/').pop();
    if (base.indexOf(qq) === 0) score += 20;
    else if (base.indexOf(qq) >= 0) score += 10;
    return score;
  }
  function fuzzyScore(text, query) {
    return fuzzyScoreLower(String(text == null ? '' : text).toLowerCase(),
      String(query == null ? '' : query).toLowerCase());
  }
  const BOUNDARY = /[\s/\-_·：:，,。.]/;
  function match(text, query) {
    const raw = String(text == null ? '' : text);
    const lower = raw.toLowerCase();
    const q = String(query == null ? '' : query).trim().toLowerCase();
    if (!q) return { score: 0, hits: [] };
    if (!lower) return null;
    const direct = lower.indexOf(q);
    if (direct >= 0) {
      const hits = [];
      for (let i = 0; i < q.length; i += 1) hits.push(direct + i);
      let score = 40 + q.length * 4;
      if (direct === 0) score += 30;
      else if (BOUNDARY.test(lower[direct - 1])) score += 14;
      score += Math.max(0, 12 - direct);
      return { score: score, hits: hits };
    }
    let ti = 0;
    let score = 0;
    let streak = 0;
    const hits = [];
    for (let qi = 0; qi < q.length; qi += 1) {
      const ch = q[qi];
      if (ch === ' ') continue;
      const idx = lower.indexOf(ch, ti);
      if (idx < 0) return null;
      if (idx === ti) { streak += 1; score += 8 + streak * 3; }
      else { streak = 0; score += Math.max(1, 5 - Math.min(4, idx - ti)); }
      if (idx === 0 || BOUNDARY.test(lower[idx - 1])) score += 5;
      hits.push(idx);
      ti = idx + 1;
    }
    return { score: score, hits: hits };
  }
  function esc(s) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }
  function highlightHtml(text, hits) {
    const s = String(text == null ? '' : text);
    if (!hits || !hits.length) return esc(s);
    const set = new Set(hits);
    let out = '';
    for (let i = 0; i < s.length; i += 1) {
      const ch = esc(s[i]);
      out += set.has(i) ? '<mark>' + ch + '</mark>' : ch;
    }
    return out;
  }
  function markKeywords(text, kws) {
    let html = esc(text || '');
    (kws || []).forEach((k) => {
      if (!k) return;
      const re = new RegExp('(' + String(k).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig');
      html = html.replace(re, '<mark>$1</mark>');
    });
    return html;
  }
  return {
    fuzzyScoreLower: fuzzyScoreLower, fuzzyScore: fuzzyScore,
    match: match, highlightHtml: highlightHtml, markKeywords: markKeywords,
  };
})();
