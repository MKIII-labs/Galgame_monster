'use strict';
/* ============================================================
   DiffViewer（Phase 2A）
   - monaco-diff：Monaco createDiffEditor（original/modified 双 model，支持
     side-by-side / unified / auto、词级高亮、语法高亮、滚动同步、只读）；
   - hunks：复用 GMIDE.diff 合成文档（HunkViewer 降级）；
   - summary / binary：占位摘要文档 + 状态条提示；
   - 模型缓存最近 4 组（LRU），主题只更新 options，滚动位置可保存/恢复。
   ============================================================ */
(function () {
  const K = window.GMIDE;
  if (!K) return;
  const CACHE_MAX = 4;
  const cache = new Map();
  let seq = 0;

  function sideBySideFor(pref, width) {
    if (pref === 'split') return true;
    if (pref === 'unified') return false;
    return Number(width || 0) >= 820;
  }
  function touch(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  }
  function trimCache(keepKey) {
    for (const key of Array.from(cache.keys())) {
      if (cache.size <= CACHE_MAX) break;
      if (key === keepKey) continue;
      const entry = cache.get(key);
      cache.delete(key);
      try { if (entry && entry.original && !entry.original.isDisposed()) entry.original.dispose(); } catch (e) { /* ignore */ }
      try { if (entry && entry.modified && !entry.modified.isDisposed()) entry.modified.dispose(); } catch (e) { /* ignore */ }
    }
  }
  function modelsFor(M, doc, path, lang) {
    const key = [path || '', doc.old_sha || '', doc.new_sha || '', doc.render_mode || '', lang || ''].join('|');
    const hit = touch(key);
    if (hit && hit.original && !hit.original.isDisposed() && hit.modified && !hit.modified.isDisposed()) return { key: key, entry: hit };
    const tag = (++seq).toString(36);
    const oldUri = M.Uri.from({ scheme: 'reviewv2', path: '/v2/' + tag + '/original' });
    const newUri = M.Uri.from({ scheme: 'reviewv2', path: '/v2/' + tag + '/modified' });
    const original = M.editor.createModel(String(doc.old_text == null ? '' : doc.old_text), lang || 'plaintext', oldUri);
    const modified = M.editor.createModel(String(doc.new_text == null ? '' : doc.new_text), lang || 'plaintext', newUri);
    const entry = { original: original, modified: modified };
    cache.set(key, entry);
    trimCache(key);
    return { key: key, entry: entry };
  }

  function open(M, host, doc, opt) {
    const o = opt || {};
    if (!M || !M.editor || typeof M.editor.createDiffEditor !== 'function') {
      throw new Error('当前 Monaco 构建不支持 DiffEditor');
    }
    if (!host || !doc) throw new Error('diff 查看器尚未挂载');
    const path = String(o.path || doc.path || '');
    const lang = o.lang || doc.language || 'plaintext';
    const theme = o.theme || 'vs';
    const sidePref = o.side || 'auto';
    let ignoreWs = !!o.ignoreWhitespace;
    M.editor.setTheme(theme);
    const picked = modelsFor(M, doc, path, lang);
    let sideBySide = sideBySideFor(sidePref, host.clientWidth || host.getBoundingClientRect().width);
    const diffEditor = M.editor.createDiffEditor(host, {
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      renderSideBySide: sideBySide,
      enableSplitViewResizing: true,
      ignoreTrimWhitespace: ignoreWs,
      renderOverviewRuler: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: 'off',
      diffWordWrap: 'off',
      renderIndicators: true,
      fontSize: 12,
      overviewRulerLanes: 0,
      scrollbar: { alwaysConsumeMouseWheel: false },
      ariaLabel: '改动差异' + (path ? '：' + path : ''),
    });
    diffEditor.setModel({ original: picked.entry.original, modified: picked.entry.modified });
    try { diffEditor.layout(); } catch (e) { /* ignore */ }
    host.setAttribute('role', 'region');
    host.setAttribute('aria-label', '改动差异' + (path ? '：' + path : ''));
    host.dataset.diffMode = 'monaco-diff';
    let ro = null;
    const onResize = function () {
      try { diffEditor.layout(); } catch (e) { /* ignore */ }
      if (sidePref === 'auto') {
        const next = sideBySideFor('auto', host.clientWidth);
        if (next !== sideBySide) {
          sideBySide = next;
          try { diffEditor.updateOptions({ renderSideBySide: next }); } catch (e) { /* ignore */ }
        }
      }
    };
    if (typeof ResizeObserver !== 'undefined') {
      try { ro = new ResizeObserver(onResize); ro.observe(host); } catch (e) { ro = null; }
    }
    const modifiedEditor = diffEditor.getModifiedEditor();
    const handle = {
      kind: 'monaco-diff',
      path: path,
      doc: doc,
      side: sidePref,
      ignoreWhitespace: ignoreWs,
      updateOptions: function (next) {
        const n = next || {};
        if (typeof n.ignoreWhitespace === 'boolean') {
          ignoreWs = n.ignoreWhitespace;
          try { diffEditor.updateOptions({ ignoreTrimWhitespace: ignoreWs }); } catch (e) { /* ignore */ }
        }
        if (n.theme) { try { M.editor.setTheme(n.theme); } catch (e) { /* ignore */ } }
        if (n.side) {
          handle.side = n.side;
          const nextSide = sideBySideFor(n.side, host.clientWidth);
          sideBySide = nextSide;
          try { diffEditor.updateOptions({ renderSideBySide: nextSide }); } catch (e) { /* ignore */ }
        }
        try { diffEditor.layout(); } catch (e) { /* ignore */ }
      },
      revealLine: function (line) {
        const ln = Number(line) || 0;
        if (ln <= 0) return;
        try { modifiedEditor.revealLineInCenter(ln); } catch (e) { /* ignore */ }
      },
      getScrollTop: function () {
        try { return Number(modifiedEditor.getScrollTop()) || 0; } catch (e) { return 0; }
      },
      setScrollTop: function (v) {
        const n = Number(v) || 0;
        if (!n) return;
        try { modifiedEditor.setScrollTop(n); } catch (e) { /* ignore */ }
      },
      getValue: function () {
        try { return modifiedEditor.getValue(); } catch (e) { return ''; }
      },
      getLineChanges: function () {
        try { return diffEditor.getLineChanges() || []; } catch (e) { return []; }
      },
      layout: function () {
        try { diffEditor.layout(); } catch (e) { /* ignore */ }
      },
      dispose: function () {
        if (ro) { try { ro.disconnect(); } catch (e) { /* ignore */ } ro = null; }
        try { diffEditor.setModel(null); } catch (e) { /* ignore */ }
        try { diffEditor.dispose(); } catch (e) { /* ignore */ }
        try { host.replaceChildren(); host.removeAttribute('data-diff-mode'); } catch (e) { /* ignore */ }
      },
      _diffEditor: diffEditor,
    };
    return handle;
  }

  /** hunks/legacy 兼容：用合成文档渲染器（HunkViewer 降级），调用方传入 GMIDE.diff.apply。 */
  function compatDocForHunks(doc) {
    return K.diff.makeDoc(doc || {});
  }
  function placeholderDoc(title, lines) {
    const rows = [{ text: String(title || ''), cls: 'dv-gap', no: '', hunk: -1 }];
    (lines || []).forEach((ln) => rows.push({ text: String(ln == null ? '' : ln), cls: 'dv-gap', no: '', hunk: -1 }));
    return { rows: rows, text: rows.map((x) => x.text).join('\n'), hunkAt: [] };
  }
  function summaryDoc(doc) {
    const st = (doc && doc.stats) || {};
    const warns = (doc && doc.warnings) || [];
    const lines = [
      '文件较大，仅返回统计摘要（' + (doc && doc.render_mode === 'summary' ? 'summary' : '二进制 / 超限') + '）',
      '+ ' + (Number(st.adds) || 0) + '  − ' + (Number(st.dels) || 0)
        + ' · 旧 ' + (Number(st.old_total) || 0) + ' 行 / 新 ' + (Number(st.new_total) || 0) + ' 行',
    ];
    warns.forEach((w) => lines.push('提示：' + w));
    lines.push('可点「在 IDE 查看」直接打开完整文件。');
    return placeholderDoc('差异摘要', lines);
  }
  function binaryDoc(doc) {
    const warns = (doc && doc.warnings) || [];
    const lines = ['二进制文件不支持文本 diff' + (doc && doc.encoding ? '（编码：' + doc.encoding + '）' : '')];
    warns.forEach((w) => lines.push('提示：' + w));
    lines.push('旧 sha：' + String((doc && doc.old_sha) || '').slice(0, 12) + ' · 新 sha：' + String((doc && doc.new_sha) || '').slice(0, 12));
    return placeholderDoc('二进制文件', lines);
  }
  /** Phase 4 补丁：改动已被外部删除 / 还原时新旧都为空，不能只画空白 DiffEditor。 */
  function emptyDoc(doc) {
    const warns = (doc && doc.warnings) || [];
    const lines = warns.map((w) => '提示：' + w);
    if (!lines.length) lines.push('当前没有可显示的差异');
    lines.push('改动可能已被删除、还原或拒绝，可点「保留并移出」把它移出队列。');
    return placeholderDoc('没有可显示的差异', lines);
  }

  function clearCache() {
    cache.forEach((entry) => {
      try { if (entry.original && !entry.original.isDisposed()) entry.original.dispose(); } catch (e) { /* ignore */ }
      try { if (entry.modified && !entry.modified.isDisposed()) entry.modified.dispose(); } catch (e) { /* ignore */ }
    });
    cache.clear();
  }

  /* PatchViewer（Phase 4）：提交 patch 走结构化 files（每个文件一个只读 Monaco 模型，
     语法高亮按文件语言，行号可按需开关）；不再把整段 patch 当纯文本猜分类。 */
  function openPatch(M, host, doc, opt) {
    const o = opt || {};
    if (!M || !M.editor) throw new Error('编辑器未加载，无法显示提交 patch');
    if (!host) throw new Error('diff 查看器尚未挂载');
    host.replaceChildren();
    const files = Array.isArray(doc && doc.files) ? doc.files : (Array.isArray(doc) ? doc : []);
    let showNumbers = o.lineNumbers !== false;
    const parts = [];
    const toolbar = document.createElement('div');
    toolbar.className = 'patch-toolbar';
    const lnBtn = document.createElement('button');
    lnBtn.type = 'button'; lnBtn.className = 'review-btn ghost patch-ln-btn';
    const setLnText = function () {
      lnBtn.textContent = '行号：' + (showNumbers ? '开' : '关');
      lnBtn.setAttribute('aria-pressed', showNumbers ? 'true' : 'false');
    };
    setLnText();
    toolbar.appendChild(lnBtn);
    host.appendChild(toolbar);
    if (!files.length) {
      const empty = document.createElement('div');
      empty.className = 'patch-empty';
      empty.textContent = '这个提交没有可显示的文本改动';
      host.appendChild(empty);
    }
    files.forEach(function (f, idx) {
      const path = String((f && f.path) || '');
      const sec = document.createElement('div');
      sec.className = 'patch-file'; sec.dataset.path = path;
      const head = document.createElement('div'); head.className = 'patch-file-head';
      const name = document.createElement('span'); name.className = 'patch-file-path';
      name.textContent = (f && f.status === 'R' && f.old_path) ? (f.old_path + ' → ' + path) : path;
      const stat = document.createElement('span'); stat.className = 'patch-file-stat';
      stat.textContent = (f && f.binary) ? '二进制' : ('+' + (Number(f && f.adds) || 0) + ' −' + (Number(f && f.dels) || 0));
      head.appendChild(name); head.appendChild(stat); sec.appendChild(head);
      const code = document.createElement('div'); code.className = 'patch-file-code';
      sec.appendChild(code);
      if (f && f.binary) {
        code.textContent = '二进制文件不支持文本 diff';
      } else {
        const fdoc = K.diff.makeDoc(f || {});
        if (!fdoc.rows.length || (fdoc.rows.length === 1 && fdoc.rows[0].cls === 'dv-gap')) {
          code.textContent = fdoc.text || '没有文本内容变化';
        } else {
          code.style.height = Math.min(520, Math.max(54, fdoc.rows.length * 19 + 12)) + 'px';
          const lang = (f && f.language) || (typeof ideLangOf === 'function' ? ideLangOf(path) : 'plaintext');
          const ed = M.editor.create(code, {
            automaticLayout: true, readOnly: true, renderLineHighlight: 'none', lineNumbersMinChars: 5,
            glyphMargin: false, folding: false, minimap: { enabled: false }, scrollBeyondLastLine: false,
            renderOverviewRuler: false, wordWrap: 'off', lineNumbers: function () { return ''; },
            theme: o.theme || 'vs',
          });
          const applied = K.diff.apply(M, ed, fdoc, {
            lang: lang, scheme: 'gitcommit', path: path,
            query: 'patch-' + (++seq) + '-' + (idx + 1), lineNumbers: showNumbers,
          });
          parts.push({ editor: ed, model: applied ? applied.model : null, rows: fdoc.rows });
        }
      }
      host.appendChild(sec);
    });
    const refreshLn = function () {
      showNumbers = !showNumbers;
      setLnText();
      parts.forEach(function (p) {
        if (!p.editor || !p.editor.getModel()) return;
        try {
          p.editor.updateOptions({
            lineNumbers: showNumbers ? function (n) { return (p.rows[n - 1] || {}).no || ''; } : function () { return ''; },
          });
        } catch (e) { /* ignore */ }
      });
    };
    lnBtn.onclick = refreshLn;
    return {
      kind: 'patch', files: files,
      lineNumbers: function () { return showNumbers; },
      setLineNumbers: function (on) { if (Boolean(on) !== showNumbers) refreshLn(); },
      getValue: function () {
        return parts.map(function (p) { try { return p.editor.getValue(); } catch (e) { return ''; } }).join('\n');
      },
      dispose: function () {
        parts.forEach(function (p) {
          try { p.editor.setModel(null); } catch (e) { /* ignore */ }
          try { p.editor.dispose(); } catch (e) { /* ignore */ }
          try { if (p.model) p.model.dispose(); } catch (e) { /* ignore */ }
        });
        parts.length = 0;
        try { host.replaceChildren(); host.removeAttribute('data-diff-mode'); } catch (e) { /* ignore */ }
      },
    };
  }

  K.diffViewer = {
    open: open,
    openPatch: openPatch,
    sideBySideFor: sideBySideFor,
    compatDocForHunks: compatDocForHunks,
    summaryDoc: summaryDoc,
    binaryDoc: binaryDoc,
    emptyDoc: emptyDoc,
    clearCache: clearCache,
    cacheSize: function () { return cache.size; },
  };
  K.patchViewer = { open: openPatch };
})();
