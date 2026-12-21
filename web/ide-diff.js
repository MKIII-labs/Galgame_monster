'use strict';
/* ============================================================
   IDE 共享 Diff 文档与只读渲染（M2.2）
   ------------------------------------------------------------
   统一 AI 变更审阅 / Git 只读 diff / Git 提交 patch 的「合成文档 + 整行装饰」：
     - makeDoc(r)          把后端 hunks 拼成带真实行号的合成文档
     - makePatchDoc(patch) 把 unified diff patch 拼成合成文档
     - apply(M, ed, doc, opt) 创建 Monaco model、绑定、整行装饰，返回 { model, decos }
   旧调用名 ideDiffDoc 继续保留（window.ideDiffDoc = makeDoc）。
   ============================================================ */
(function () {
  const K = window.GMIDE;
  if (!K) return;

  /* hunks → 合成文档：每个 hunk 依次是「旧块行」「新块行」，块之间一行灰字折叠提示。
     删除行给旧行号，新增行给新行号；hunkAt 记录每个改动段起始行供逐段审阅定位。 */
  function makeDoc(r) {
    const rows = [];
    const hunkAt = [];
    (r.hunks || []).forEach((h, hi) => {
      const gap = Number(h.gap_before) || 0;
      if (gap > 0) rows.push({ text: '⋯ ' + gap + ' 个隐藏的行 ⋯', cls: 'dv-gap', no: '', hunk: hi });
      hunkAt.push(rows.length + 1);
      const o = h.old || [], n = h.new || [];
      const ok = h.old_kinds || [], nk = h.new_kinds || [];
      o.forEach((line, i) => rows.push({
        text: line, cls: ok[i] === 'del' ? 'dv-del' : 'dv-ctx-old', no: String((Number(h.old_start) || 1) + i),
      }));
      n.forEach((line, i) => rows.push({
        text: line, cls: nk[i] === 'ins' ? 'dv-ins' : 'dv-ctx-new', no: String((Number(h.new_start) || 1) + i),
      }));
    });
    const tail = Number(r.gap_after) || 0;
    if (tail > 0) rows.push({ text: '⋯ ' + tail + ' 个隐藏的行 ⋯', cls: 'dv-gap', no: '', hunk: -1 });
    if (!rows.length) rows.push({ text: '这次改动没有可显示的内容', cls: 'dv-gap', no: '', hunk: -1 });
    return { rows: rows, text: rows.map((x) => x.text).join('\n'), hunkAt: hunkAt };
  }

  /* unified diff patch → 合成文档（Git 提交历史查看用）。 */
  function makePatchDoc(patch) {
    const rows = [];
    String(patch || '').split('\n').forEach((ln) => {
      let cls = 'dv-ctx-new';
      if (ln.startsWith('+++') || ln.startsWith('---') || ln.startsWith('diff --git') ||
          ln.startsWith('index ') || ln.startsWith('new file') || ln.startsWith('deleted file') ||
          ln.startsWith('old mode') || ln.startsWith('new mode') || ln.startsWith('@@') || ln.startsWith('Binary files')) {
        cls = 'dv-gap';
      } else if (ln.startsWith('+')) {
        cls = 'dv-ins';
      } else if (ln.startsWith('-')) {
        cls = 'dv-del';
      }
      rows.push({ text: ln, cls: cls });
    });
    if (!rows.length) rows.push({ text: '这个提交没有可显示的文本改动', cls: 'dv-gap' });
    return { rows: rows, text: rows.map((x) => x.text).join('\n'), hunkAt: [] };
  }

  /* 在只读 Monaco 编辑器里显示合成文档：统一 model 创建 / 行号映射 / 整行装饰。 */
  function apply(M, ed, doc, opt) {
    if (!M || !ed || !doc) return null;
    const o = opt || {};
    const uri = M.Uri.from({ scheme: o.scheme || 'review', path: '/' + String(o.path || ''), query: o.query || '' });
    M.editor.setTheme(o.theme || 'vs');
    const model = M.editor.createModel(doc.text, o.lang || 'plaintext', uri);
    ed.setModel(model);
    ed.updateOptions({
      lineNumbers: o.lineNumbers === false ? () => '' : (n) => (doc.rows[n - 1] || {}).no || '',
    });
    const decos = [];
    (doc.rows || []).forEach((row, i) => {
      if (!row.cls) return;
      decos.push({
        range: { startLineNumber: i + 1, startColumn: 1, endLineNumber: i + 1, endColumn: 1 },
        options: { isWholeLine: true, className: row.cls },
      });
    });
    const ids = ed.deltaDecorations(o.oldDecos || [], decos);
    return { model: model, decos: ids };
  }

  window.ideDiffDoc = makeDoc;
  K.diff = { makeDoc: makeDoc, makePatchDoc: makePatchDoc, apply: apply };
})();
