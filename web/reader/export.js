// -*- coding: utf-8 -*-
/* 阅读器导出（译文 PDF / 双语 PDF / Markdown / 版式译文）：前端只负责发起与保存文件。
   Phase 4B2b 按实例工厂创建。 */
(function () {
  'use strict';

  const RDR = window.RDReader;
  const EXPORT_LABEL = { mono: '仅译文 PDF', dual: '双语 PDF', md: 'Markdown', 'layout-mono': '版式译文 PDF', 'layout-dual': '版式双语 PDF' };

  RDR.makeExport = function (ctx) {
    const RD = ctx.rd, $ = ctx.$, toast = ctx.toast, apiCall = ctx.apiCall, callHook = ctx.callHook, sessionId = ctx.sessionId;
    const rootEl = () => (typeof ctx.root === 'function' ? ctx.root() : ctx.root);

    function exportStat() {
      const tr = RD.translations || {};
      let total = 0, done = 0;
      (RD.doc && RD.doc.blocks || []).forEach((b) => {
        if (['figure', 'formula', 'ref', 'table', 'meta'].includes(b.kind)) return;
        if (!String(b.text || '').trim()) return;
        total++;
        if (String(tr[b.id] || '').trim()) done++;
      });
      return { total, done, missing: total - done };
    }
    async function exportDoc(mode) {
      if (!RD.doc) return;
      const st = exportStat();
      if (mode !== 'md') {
        if (!st.done) { toast('还没有译文：先点「译全文」或「译本页」', 'error'); return; }
        if (st.missing && !(await appConfirm('还有 ' + st.missing + ' 段没有译文，导出时会保留原文。继续导出？', { okText: '继续导出' }))) return;
      }
      const root = rootEl();
      const btns = root ? Array.from(root.querySelectorAll('[data-exp]')) : [];
      btns.forEach((b) => { b.disabled = true; });
      const statEl = $('.rd-stat'), oldStat = statEl ? statEl.textContent : '';
      if (statEl) statEl.textContent = '正在生成' + (EXPORT_LABEL[mode] || '文件') + '…';
      try {
        const r = await apiCall('/api/reader/export', { session_id: sessionId(), path: RD.rel, lang: 'zh', mode });
        if (!r || !r.ok) throw new Error((r && r.error) || '导出失败');
        if (statEl) statEl.textContent = '正在写入文件…';
        const saved = await saveExport(r);
        if (saved === 'canceled') return;
        toast('已导出：' + saved + (r.missing ? '（' + r.missing + ' 段缺译，已保留原文）' : ''), 'ok');
      } catch (e) {
        toast('导出失败：' + (e.message || e), 'error');
      } finally {
        btns.forEach((b) => { b.disabled = false; });
        if (statEl) { statEl.textContent = oldStat; if (RD.totalBlocks) callHook('updateStat'); }
      }
    }
    /* Electron：主进程弹保存框并流式写盘；浏览器：fetch 成 blob 再触发下载。 */
    async function saveExport(info) {
      const url = location.origin + info.url;
      if (window.gmWin && typeof window.gmWin.saveUrl === 'function') {
        const r = await window.gmWin.saveUrl({ url, name: info.name, method: 'GET', headers: authHeaders(), title: '保存导出文件' });
        if (r && r.ok) return r.path;
        if (r && r.canceled) return 'canceled';
        throw new Error((r && r.error) || '保存失败');
      }
      const res = await fetch(url, { headers: authHeaders() });
      if (!res.ok) throw new Error('下载失败（HTTP ' + res.status + '）');
      downloadBlob(await res.blob(), info.name);
      return info.name;
    }

    return { exportStat, exportDoc };
  };
})();
