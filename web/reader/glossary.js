// -*- coding: utf-8 -*-
/* 阅读器术语表（按文档缓存，可人工编辑 / 锁定 / 重新抽取）；Phase 4B2b 按实例工厂创建。 */
(function () {
  'use strict';

  const RDR = window.RDReader;
  const LAYER_LABEL = { user: '用户', domain: '领域', auto: '自动' };
  const lockTitle = (on) => on ? '已锁定：译文必须使用这个译名；点击解锁' : '未锁定：点击锁定后译文必须使用这个译名';

  RDR.makeGlossary = function (ctx) {
    const RD = ctx.rd, $ = ctx.$, toast = ctx.toast, apiCall = ctx.apiCall, sessionId = ctx.sessionId;
    const rootEl = () => (typeof ctx.root === 'function' ? ctx.root() : ctx.root);

    function glossEls() {
      const root = rootEl();
      return root ? { box: $('.rd-gloss', root), list: $('.rd-gloss-list', root), n: $('.rd-gloss-n', root) } : {};
    }
    function renderGlossary(terms) {
      const els = glossEls();
      if (!els.list) return;
      els.list.innerHTML = '';
      if (els.n) els.n.textContent = terms && terms.length ? terms.length + ' 条' : '';
      if (!terms || !terms.length) {
        els.list.innerHTML = '<div class="rd-gloss-empty">还没有术语表，点「重新生成」从全文抽取</div>';
        return;
      }
      terms.forEach((t) => {
        const layer = t.layer || 'auto';
        const row = document.createElement('div');
        row.className = 'rd-gloss-row';
        row.dataset.layer = layer;
        row.dataset.locked = t.locked ? '1' : '';
        row.dataset.orig = t.dst || '';
        const tag = document.createElement('span');
        tag.className = 'rd-gloss-tag ' + layer;
        tag.textContent = LAYER_LABEL[layer] || '自动';
        const src = document.createElement('span');
        src.className = 'rd-gloss-src';
        src.textContent = t.src || '';
        const dst = document.createElement('input');
        dst.className = 'rd-gloss-dst';
        dst.value = t.dst || '';
        const lock = document.createElement('button');
        lock.className = 'rd-gloss-lock';
        lock.title = lockTitle(!!t.locked);
        lock.setAttribute('aria-label', lock.title);
        lock.onclick = () => {
          const on = row.dataset.locked !== '1';
          row.dataset.locked = on ? '1' : '';
          lock.title = lockTitle(on);
          lock.setAttribute('aria-label', lock.title);
        };
        const x = document.createElement('button');
        x.className = 'rd-gloss-x';
        x.title = '删除这一条';
        x.textContent = '✕';
        x.onclick = () => { row.remove(); };
        row.append(tag, src, dst, lock, x);
        els.list.appendChild(row);
      });
    }
    async function loadGlossary() {
      if (!RD.rel) return;
      try {
        const r = await apiCall('/api/reader/glossary', { session_id: sessionId(), path: RD.rel, lang: 'zh' });
        renderGlossary((r && r.terms) || []);
      } catch (e) { renderGlossary([]); }
    }
    async function saveGlossary() {
      const els = glossEls();
      if (!els.list) return;
      const terms = [];
      els.list.querySelectorAll('.rd-gloss-row').forEach((row) => {
        const s = $('.rd-gloss-src', row), d = $('.rd-gloss-dst', row);
        if (s && d && s.textContent.trim() && d.value.trim()) {
          const edited = d.value.trim() !== (row.dataset.orig || '');
          terms.push({
            src: s.textContent.trim(), dst: d.value.trim(),
            layer: edited ? 'user' : (row.dataset.layer || 'auto'),
            locked: row.dataset.locked === '1',
          });
        }
      });
      const r = await apiCall('/api/reader/glossary', { session_id: sessionId(), path: RD.rel, lang: 'zh', action: 'save', terms });
      if (r && r.ok) { renderGlossary(r.terms || terms); toast('术语表已保存（之后翻译/重译会生效）', 'ok'); }
      else toast('术语表保存失败：' + ((r && r.error) || '未知错误'), 'error');
    }
    async function regenGlossary(btn) {
      if (!RD.rel) return;
      const label = btn ? btn.textContent : '';
      if (btn) { btn.disabled = true; btn.textContent = '抽取中…'; }
      try {
        const r = await apiCall('/api/reader/glossary', { session_id: sessionId(), path: RD.rel, lang: 'zh', action: 'regenerate' });
        if (!r || !r.ok) throw new Error((r && r.error) || '抽取失败');
        renderGlossary(r.terms || []);
        toast('术语表已重新生成（' + (r.terms || []).length + ' 条）', 'ok');
      } catch (e) {
        toast('术语表生成失败：' + (e.message || e), 'error');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = label || '重新生成'; }
      }
    }

    return { renderGlossary, loadGlossary, saveGlossary, regenGlossary };
  };
})();
