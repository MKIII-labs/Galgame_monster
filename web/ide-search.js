'use strict';
/* ============================================================
   IDE SearchView / 替换（P3）
   ------------------------------------------------------------
   - 范围：当前文件（走 Monaco model，即时且可单步撤销）/ 沙箱（SSE 流式：
     进度、命中数、取消）；支持 include / exclude、正则、区分大小写、语义搜索。
   - 替换：dry-run 预览影响文件与未保存冲突 → 确认写盘（后端一次 undo 事务）
     → 「撤销上次替换」/ toast 动作撤销；跳转结果不丢搜索上下文。
   - 对外保留 ideSearch / ideReplaceAll / ideRevealLine 等全局入口。
   ============================================================ */
const IDE_HIT_RE = /^(.+?):(\d+):\s?(.*)$/;
const IDE_SEARCH_MAX_HITS = 500;

function ideRevealLine(rel, line) {
  if (!state.ideOpen || state.ideOpen !== rel || !state.ideEditor) return;
  const n = Math.max(1, parseInt(line, 10) || 1);
  const model = state.ideEditor.getModel();
  const M = state.ideMonaco;
  if (model && M && M.Selection) state.ideEditor.setSelection(new M.Selection(n, 1, n, model.getLineMaxColumn(n)));
  state.ideEditor.revealLineInCenter(n);
  state.ideEditor.focus();
}

function ideSearchEls() {
  return {
    box: document.getElementById('ide-search-hits'),
    inp: document.getElementById('ide-search-input'),
    status: document.getElementById('ide-search-status'),
    progress: document.getElementById('ide-search-progress'),
    bar: document.querySelector('#ide-search-progress .ide-search-bar'),
    cancel: document.getElementById('ide-search-cancel'),
    undo: document.getElementById('ide-replace-undo'),
  };
}
function ideSearchStatus(text, kind) {
  const el = ideSearchEls().status;
  if (!el) return;
  el.textContent = text || '';
  el.className = 'ide-search-status' + (kind ? (' ' + kind) : '');
  el.classList.toggle('hidden', !text);
}
function ideSearchProgress(show, ratio) {
  const { progress, bar } = ideSearchEls();
  if (!progress) return;
  progress.classList.toggle('hidden', !show);
  if (bar && typeof ratio === 'number') bar.style.width = Math.max(0, Math.min(100, Math.round(ratio * 100))) + '%';
}
function ideSearchCancelVisible(on) {
  const b = ideSearchEls().cancel;
  if (b) b.classList.toggle('hidden', !on);
}
function ideSearchScope() {
  const f = document.getElementById('ide-search-scope-file');
  return f && f.checked ? 'file' : 'sandbox';
}
function ideSearchOptions() {
  const g = (id) => document.getElementById(id);
  return {
    scope: ideSearchScope(),
    regex: !!(g('ide-search-regex') && g('ide-search-regex').checked),
    caseSensitive: !!(g('ide-search-case') && g('ide-search-case').checked),
    semantic: !!(g('ide-search-semantic') && g('ide-search-semantic').checked),
    include: ((g('ide-search-include') || {}).value || '').trim(),
    exclude: ((g('ide-search-exclude') || {}).value || '').trim(),
  };
}
function ideCompileRegex(query, regex, caseSensitive) {
  const src = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(src, caseSensitive ? 'g' : 'gi');
}
function ideCurrentFileText() {
  const rel = state.ideOpen;
  if (!rel) return null;
  const model = state.ideModels && state.ideModels[rel];
  if (model && typeof model.getValue === 'function') return model.getValue();
  const cached = state.ideCache && state.ideCache[rel];
  if (cached && typeof cached.text === 'string') return cached.text;
  const ta = document.getElementById('ide-text');
  return ta ? (ta.value || '') : '';
}
function ideBindHitClicks(box, items) {
  if (!box) return;
  box.querySelectorAll('.ide-hit').forEach((el) => {
    el.onclick = () => {
      const it = items[Number(el.dataset.i)];
      if (!it) return;
      box.querySelectorAll('.ide-hit.active').forEach((x) => x.classList.remove('active'));
      el.classList.add('active');
      openIdeFile(it.path, { pin: true }).then(() => {
        if (it.line) ideRevealLine(it.path, it.line);
      });
    };
  });
}
function ideRenderSearchHits(items, meta) {
  const { box } = ideSearchEls();
  if (!box) return;
  const list = items || [];
  if (!list.length) {
    box.innerHTML = '<div class="ide-empty">' + escapeHtml((meta && meta.empty) || '无匹配') + '</div>';
    return;
  }
  const shown = list.slice(0, IDE_SEARCH_MAX_HITS);
  box.innerHTML = '<div class="ide-search-count">' + shown.length + ' 个结果'
    + (meta && meta.total != null && meta.total > shown.length ? '（共 ' + meta.total + ' 处）' : '')
    + (meta && meta.truncated ? ' · 已截断' : '') + '</div>'
    + shown.map((it, i) => '<div class="ide-hit" data-i="' + i + '" title="'
      + escapeHtml(it.path + (it.line ? ':' + it.line : '')) + '">'
      + '<span class="ide-hit-path">' + escapeHtml(it.path) + (it.line ? ':' + it.line : '')
      + (it.symbol ? ' · ' + escapeHtml(it.symbol) : '') + '</span>'
      + '<span class="ide-hit-text">' + escapeHtml(it.text || '') + '</span></div>').join('');
  ideBindHitClicks(box, shown);
}
function ideCancelPendingSearch() {
  const ctrl = state.ideSearchAbort;
  state.ideSearchAbort = null;
  if (ctrl && typeof ctrl.abort === 'function') {
    try { ctrl.abort(); } catch (e) { /* 忽略 */ }
  }
}
async function ideSearchCurrentFile(pat, opts, seq) {
  const { box } = ideSearchEls();
  const rel = state.ideOpen;
  if (!rel) {
    ideSearchStatus('当前文件搜索：先打开一个文件', 'error');
    if (box) box.innerHTML = '<div class="ide-empty">先打开一个文件</div>';
    return;
  }
  let rx;
  try { rx = ideCompileRegex(pat, opts.regex, opts.caseSensitive); }
  catch (e) {
    ideSearchStatus('正则写错了：' + ((e && e.message) || e), 'error');
    if (box) box.innerHTML = '<div class="ide-empty">正则写错了：' + escapeHtml((e && e.message) || String(e)) + '</div>';
    return;
  }
  const text = ideCurrentFileText();
  if (text == null) return;
  const lines = text.split(/\r?\n/);
  const items = [];
  let total = 0;
  for (let i = 0; i < lines.length; i += 1) {
    rx.lastIndex = 0;
    if (!rx.test(lines[i])) continue;
    total += 1;
    if (items.length < IDE_SEARCH_MAX_HITS) {
      items.push({ path: rel, line: i + 1, text: lines[i].trim().slice(0, 200) });
    }
  }
  if (seq !== state.ideSearchSeq) return;
  ideSearchProgress(false);
  ideSearchStatus('当前文件 · ' + total + ' 处命中' + (total > items.length ? '（已截断）' : ''), total ? '' : 'muted');
  ideRenderSearchHits(items, { total: total, truncated: total > items.length, empty: '当前文件无匹配' });
}
async function ideSemanticSearch(pat, box, seq) {
  const stale = () => seq != null && seq !== state.ideSearchSeq;
  ideSearchStatus('语义检索中…', 'muted');
  box.innerHTML = '<div class="ide-empty">语义检索中…</div>';
  try {
    const r = await api('/api/codeindex/search', {
      session_id: state.sessions.current, query: pat, limit: 20,
    });
    if (stale()) return;
    if (r && r.building) {
      const st = r.status || {};
      ideSearchStatus('索引构建中 ' + (st.done || 0) + '/' + (st.total || '?') + ' 文件', 'muted');
      box.innerHTML = '<div class="ide-empty">全仓索引构建中（'
        + escapeHtml((st.done || 0) + '/' + (st.total || '?'))
        + ' 文件）…稍后再试</div>';
      return;
    }
    if (!r || !r.ok) {
      ideSearchStatus('语义检索失败', 'error');
      box.innerHTML = '<div class="ide-empty">'
        + escapeHtml((r && r.error) || '语义检索失败') + '</div>';
      return;
    }
    const items = r.items || [];
    if (!items.length) {
      ideSearchStatus('语义检索：无命中', 'muted');
      box.innerHTML = '<div class="ide-empty">没有语义命中</div>';
      return;
    }
    ideSearchStatus('语义检索 · ' + items.length + ' 个结果', '');
    box.innerHTML = '<div class="ide-search-count">' + items.length + ' 个结果</div>'
      + items.map((it, i) => '<div class="ide-hit" data-i="' + i + '" title="'
      + escapeHtml(it.path + ':' + it.start) + '">'
      + '<span class="ide-hit-path">' + escapeHtml(it.path) + ':' + Number(it.start)
      + (it.symbol ? ' · ' + escapeHtml(it.symbol) : '') + '</span>'
      + '<span class="ide-hit-text">' + escapeHtml((it.snippet || '').split('\n')[0] || '')
      + '</span></div>').join('');
    ideBindHitClicks(box, items.map((it) => ({ path: it.path, line: it.start, text: '' })));
  } catch (e) {
    if (stale()) return;
    ideSearchStatus('语义检索失败：' + e, 'error');
    box.innerHTML = '<div class="ide-empty">语义检索失败：' + escapeHtml(String(e)) + '</div>';
  }
}
async function ideSearchStream(pat, opts, seq) {
  const { box } = ideSearchEls();
  const ctrl = new AbortController();
  state.ideSearchAbort = ctrl;
  ideSearchStatus('搜索中…', 'muted');
  ideSearchProgress(true, 0);
  ideSearchCancelVisible(true);
  box.innerHTML = '<div class="ide-empty">搜索中…</div>';
  const qs = new URLSearchParams({
    session_id: String(state.sessions.current || ''),
    query: pat,
    regex: opts.regex ? '1' : '0',
    case: opts.caseSensitive ? '1' : '0',
    include: opts.include || '',
    exclude: opts.exclude || '',
  });
  let done = null;
  let errText = '';
  let lastProgress = { scanned: 0, total: 0, hits: 0 };
  try {
    const res = await fetch('/api/ide/search/stream?' + qs.toString(), {
      headers: authHeaders(), signal: ctrl.signal,
    });
    const ct = String(res.headers.get('content-type') || '');
    if (!ct.includes('text/event-stream')) {
      let j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      throw new Error((j && j.error) || ('HTTP ' + res.status));
    }
    await readSSE(res, (obj) => {
      if (seq !== state.ideSearchSeq) return false;
      if (!obj || typeof obj !== 'object') return undefined;
      if (obj.type === 'progress') {
        lastProgress = obj;
        const total = Number(obj.total) || 0;
        const scanned = Number(obj.scanned) || 0;
        ideSearchStatus('已扫描 ' + scanned + '/' + total + ' 文件 · 命中 ' + (obj.hits || 0) + ' 处', 'muted');
        ideSearchProgress(true, total ? scanned / total : 0);
      } else if (obj.type === 'done') {
        done = obj;
      } else if (obj.type === 'error') {
        errText = String(obj.error || '搜索失败');
      }
      return undefined;
    }, {
      signal: ctrl.signal,
      shouldStop: () => seq !== state.ideSearchSeq,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      if (seq === state.ideSearchSeq) {
        ideSearchStatus('已取消搜索', 'muted');
        if (box) box.innerHTML = '<div class="ide-empty">已取消</div>';
      }
      return;
    }
    if (seq !== state.ideSearchSeq) return;
    const msg = (e && e.message) || String(e);
    ideSearchStatus('搜索失败：' + msg, 'error');
    box.innerHTML = '<div class="ide-empty">搜索失败：' + escapeHtml(msg) + '</div>';
    return;
  } finally {
    if (state.ideSearchAbort === ctrl) state.ideSearchAbort = null;
    if (seq === state.ideSearchSeq) {
      ideSearchProgress(false);
      ideSearchCancelVisible(false);
    }
  }
  if (seq !== state.ideSearchSeq) return;
  if (errText) {
    ideSearchStatus('搜索失败：' + errText, 'error');
    box.innerHTML = '<div class="ide-empty">' + escapeHtml(errText) + '</div>';
    return;
  }
  if (!done) {
    ideSearchStatus('已取消搜索（已扫描 ' + lastProgress.scanned + '/' + lastProgress.total + '）', 'muted');
    return;
  }
  const hits = done.hits || [];
  const total = Number(done.total) || hits.length;
  const bits = [total + ' 处命中', (done.files || []).length + ' 个文件'];
  if (done.scanned != null) bits.push('已扫描 ' + done.scanned + '/' + (done.total_files || done.scanned));
  if (done.skipped) bits.push('跳过 ' + done.skipped + ' 个二进制/大文件');
  if (done.truncated) bits.push('已截断');
  ideSearchStatus(bits.join(' · '), total ? '' : 'muted');
  if (typeof ideProbe === 'function') ideProbe('search.end', { hits: total, files: (done.files || []).length });
  ideRenderSearchHits(hits, {
    total: total, truncated: !!done.truncated, empty: '无匹配',
  });
  if (box && hits.length) {
    const cnt = box.querySelector('.ide-search-count');
    if (cnt) cnt.setAttribute('data-total', String(total));
  }
}
async function ideSearch() {
  const { box, inp } = ideSearchEls();
  if (!box || !inp) return;
  const pat = (inp.value || '').trim();
  const seq = (state.ideSearchSeq || 0) + 1;
  state.ideSearchSeq = seq;
  ideCancelPendingSearch();
  ideSearchProgress(false);
  ideSearchCancelVisible(false);
  if (!pat) {
    box.innerHTML = '';
    ideSearchStatus('');
    return;
  }
  const opts = ideSearchOptions();
  if (typeof ideProbe === 'function') ideProbe('search.start', { scope: opts.scope, semantic: !!opts.semantic });
  if (opts.semantic) return ideSemanticSearch(pat, box, seq);
  if (opts.scope === 'file') return ideSearchCurrentFile(pat, opts, seq);
  return ideSearchStream(pat, opts, seq);
}
function ideSearchCancel() {
  if (typeof ideProbe === 'function') ideProbe('search.cancel');
  state.ideSearchSeq = (state.ideSearchSeq || 0) + 1;
  ideCancelPendingSearch();
  ideSearchCancelVisible(false);
  ideSearchProgress(false);
  ideSearchStatus('已取消搜索', 'muted');
  const { box } = ideSearchEls();
  if (box) box.innerHTML = '<div class="ide-empty">已取消</div>';
}
function ideUpdateUndoReplaceBtn() {
  const { undo } = ideSearchEls();
  if (!undo) return;
  const last = state.ideLastReplace;
  undo.classList.toggle('hidden', !(last && last.token));
  if (last) undo.title = '撤销上次替换：' + (last.total || 0) + ' 处 / ' + ((last.files || []).length) + ' 个文件';
}
async function ideUndoLastReplace() {
  const last = state.ideLastReplace;
  if (!last || !last.token) return toast('没有可撤销的替换');
  const btn = ideSearchEls().undo;
  if (btn) btn.disabled = true;
  try {
    let r = null;
    try { r = await api('/api/agent/undo', { session_id: state.sessions.current, token: last.token }); }
    catch (e) {
      toast('撤销替换失败：' + e, 'error', { action: { label: '重试', run: () => ideUndoLastReplace() } });
      return;
    }
    if (r && Array.isArray(r.failed) && r.failed.length) {
      toast('撤销替换失败：' + (r.error || '快照过期'), 'error');
      return;
    }
    if (!r || r.ok === false) {
      toast('撤销替换失败：' + ((r && r.error) || '快照已过期'), 'error');
      return;
    }
    state.ideLastReplace = null;
    ideUpdateUndoReplaceBtn();
    await ideReloadFiles(last.files || []);
    if (typeof ideProbe === 'function') ideProbe('replace.undo', { total: last.total || 0 });
    toast('已撤销替换（' + (last.total || 0) + ' 处）');
    if (typeof ideRefreshGitMarks === 'function') ideRefreshGitMarks();
    ideSearch();
  } finally {
    if (btn) btn.disabled = false;
  }
}
/* 全局替换：先 dry_run 出方案（改几个文件、改哪几处、未保存冲突），确认后才写盘。
   沙箱替换由后端登记一次 undo 事务，可立即撤销。 */
async function ideReplaceAll() {
  const inp = document.getElementById('ide-search-input');
  const rin = document.getElementById('ide-replace-input');
  if (!inp || !rin) return;
  const query = (inp.value || '').trim();
  if (!query) return toast('先在搜索框输入要查找的内容');
  const opts = ideSearchOptions();
  const replacement = rin.value || '';
  if (opts.scope === 'file') {
    const rel = state.ideOpen;
    if (!rel) return toast('先打开一个文件');
    let rx;
    try { rx = ideCompileRegex(query, opts.regex, opts.caseSensitive); }
    catch (e) { return toast('正则写错了：' + ((e && e.message) || e), 'error'); }
    const before = ideCurrentFileText();
    if (before == null) return toast('当前文件内容不可用');
    let count = 0;
    const probe = new RegExp(rx.source, rx.flags);
    before.replace(probe, () => { count += 1; return ''; });
    if (!count) return toast('当前文件没有匹配到内容');
    const dirtyNote = state.ideDirtyMap[rel] ? '\n（当前文件有未保存修改：替换后仍可 Ctrl+Z 撤销）' : '';
    ideConfirm('替换当前文件', '将在「' + rel + '」里替换 ' + count + ' 处。' + dirtyNote, '全部替换', async () => {
      const ed = state.ideEditor;
      const model = state.ideModels[rel];
      if (ed && model) {
        const prev = model.getValue();
        const next = prev.replace(ideCompileRegex(query, opts.regex, opts.caseSensitive), () => replacement);
        if (next === prev) return toast('内容没有变化');
        try {
          ed.pushUndoStop();
          ed.executeEdits('gm-replace-current', [{ range: model.getFullModelRange(), text: next, forceMoveMarkers: true }]);
          ed.pushUndoStop();
        } catch (e) {
          model.setValue(next);
        }
        ideSetDirty(rel, true);
        idePinTab(rel);
        toast('已替换当前文件 ' + count + ' 处（Ctrl+Z 可撤销）', 'success', {
          action: {
            label: '撤销', run: () => {
              try { ed.trigger('gm-replace-undo', 'undo', null); } catch (e) { /* 忽略 */ }
              ideSetDirty(rel, true);
              ideSearch();
            },
          },
        });
      } else {
        const ta = document.getElementById('ide-text');
        if (!ta) return toast('编辑器未就绪');
        const prev = ta.value;
        ta.value = prev.replace(ideCompileRegex(query, opts.regex, opts.caseSensitive), () => replacement);
        ideSetDirty(rel, true);
        toast('已替换当前文件 ' + count + ' 处', 'success', {
          action: { label: '撤销', run: () => { ta.value = prev; ideSetDirty(rel, true); ideSearch(); } },
        });
      }
      ideSearch();
    });
    return;
  }
  const base = {
    session_id: state.sessions.current, query: query, replacement: replacement,
    regex: opts.regex, case: opts.caseSensitive, glob: opts.include, exclude: opts.exclude, dry_run: true,
  };
  const btn = document.getElementById('ide-replace-all');
  if (btn) btn.disabled = true;
  try {
    const plan = await api('/api/ide/replace', base);
    if (!plan || !plan.ok) return toast((plan && plan.error) || '算方案失败');
    if (!plan.total) return toast('没有匹配到内容');
    const files = plan.files || [];
    const lines = files.slice(0, 10).map((f) => (f.path || f) + '（' + (f.count != null ? f.count + ' 处' : '') + '）');
    const more = files.length > 10 ? '\n… 共 ' + files.length + ' 个文件' : '';
    const skip = plan.skipped ? '\n（跳过 ' + plan.skipped + ' 个非 UTF-8 / 超大文件）' : '';
    const cut = plan.truncated ? '\n（已达单次上限，剩余部分请再执行一次）' : '';
    const dirty = files.map((f) => f.path || f).filter((p) => state.ideDirtyMap[p]);
    const dirtyNote = dirty.length
      ? '\n（其中 ' + dirty.length + ' 个已打开文件有未保存修改，替换后不会覆盖你的编辑：' + dirty.slice(0, 3).join('、')
        + (dirty.length > 3 ? ' 等' : '') + '）'
      : '';
    ideConfirm('全局替换', '将在 ' + files.length + ' 个文件里替换 ' + plan.total + ' 处：\n'
        + lines.join('\n') + more + skip + cut + dirtyNote, '全部替换', async () => {
        let done = null;
        try {
          done = await api('/api/ide/replace', Object.assign({}, base, { dry_run: false }));
        } catch (e) { return toast('替换失败：' + e); }
        if (!done || !done.ok) return toast((done && done.error) || '替换失败');
        const paths = (done.files || []).map((x) => x.path || x);
        state.ideLastReplace = done.token ? { token: done.token, files: paths, total: done.total || 0 } : null;
        ideUpdateUndoReplaceBtn();
        await ideReloadFiles(paths);
        toast('已替换 ' + done.total + ' 处（' + paths.length + ' 个文件）', 'success', done.token ? {
          action: { label: '撤销', run: () => ideUndoLastReplace() },
        } : undefined);
        if (typeof ideRefreshGitMarks === 'function') ideRefreshGitMarks();
        ideSearch();
      });
  } catch (e) {
    toast('替换失败：' + e);
  } finally {
    if (btn) btn.disabled = false;
  }
}
function ideSearchBindUI() {
  if (ideSearchBindUI._done) return;
  const searchInp = document.getElementById('ide-search-input');
  if (!searchInp) return;
  ideSearchBindUI._done = true;
  let searchTimer = 0;
  const runSearch = () => { clearTimeout(searchTimer); searchTimer = 0; ideSearch(); };
  const showPending = () => {
    const box = document.getElementById('ide-search-hits');
    const q = (searchInp.value || '').trim();
    if (box && q) box.innerHTML = '<div class="ide-empty">搜索中…</div>';
    else if (box) box.innerHTML = '';
  };
  searchInp.addEventListener('input', (e) => {
    if (e.isComposing) return;
    showPending();
    clearTimeout(searchTimer);
    if ((searchInp.value || '').trim()) searchTimer = setTimeout(runSearch, 220);
    else { state.ideSearchSeq = (state.ideSearchSeq || 0) + 1; ideCancelPendingSearch(); }
  });
  searchInp.addEventListener('compositionend', () => {
    showPending();
    clearTimeout(searchTimer);
    if ((searchInp.value || '').trim()) searchTimer = setTimeout(runSearch, 60);
  });
  searchInp.addEventListener('keydown', (e) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Enter') { e.preventDefault(); runSearch(); }
    if (e.key === 'Escape') { e.preventDefault(); ideSearchCancel(); }
  });
  const rerun = () => { if ((searchInp.value || '').trim()) runSearch(); };
  ['ide-search-semantic', 'ide-search-regex', 'ide-search-case'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', rerun);
  });
  ['ide-search-scope-file', 'ide-search-scope-sandbox'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', () => {
      const fileScope = ideSearchScope() === 'file';
      const sem = document.getElementById('ide-search-semantic');
      if (fileScope && sem && sem.checked) sem.checked = false;
      rerun();
    });
  });
  ['ide-search-include', 'ide-search-exclude'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter') { e.preventDefault(); runSearch(); }
    });
  });
  const cancelBtn = document.getElementById('ide-search-cancel');
  if (cancelBtn) cancelBtn.onclick = () => ideSearchCancel();
  const repAll = document.getElementById('ide-replace-all');
  if (repAll) repAll.onclick = () => ideReplaceAll();
  const undoBtn = document.getElementById('ide-replace-undo');
  if (undoBtn) undoBtn.onclick = () => ideUndoLastReplace();
  const repInp = document.getElementById('ide-replace-input');
  if (repInp) {
    repInp.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter') { e.preventDefault(); ideReplaceAll(); }
    });
  }
  ideUpdateUndoReplaceBtn();
}
document.addEventListener('gm:panel-mounted', (e) => {
  if (e.detail && e.detail.id === 'ide-panel') ideSearchBindUI();
});
window.ideSearchCancel = ideSearchCancel;
window.ideUndoLastReplace = ideUndoLastReplace;
window.GMIDE = window.GMIDE || {};
GMIDE.search = {
  version: 'p3',
  bindUi: ideSearchBindUI,
  search: ideSearch,
  cancel: ideSearchCancel,
  replaceAll: ideReplaceAll,
  undoLastReplace: ideUndoLastReplace,
  revealLine: ideRevealLine,
};
