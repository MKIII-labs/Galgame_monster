'use strict';
/* 笔记版本对比：Phase 4 起不再手写 LCS，直接消费服务端 DiffService 的 DiffDocument
   （hunks + word_diff 词级 segments），复用 GMIDE.diff.rowsFromDoc 的统一逐行模型。 */
(function () {
  if (window.NoteDiff) return;
  function rowsFromDoc(doc) {
    const diff = window.GMIDE && window.GMIDE.diff;
    if (diff && typeof diff.rowsFromDoc === 'function') return diff.rowsFromDoc(doc || {});
    return { rows: [{ kind: 'gap', text: '差异组件尚未加载', hunk: -1 }], hunkAt: [] };
  }
  window.NoteDiff = { rowsFromDoc: rowsFromDoc };
})();
