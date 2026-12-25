'use strict';
/* ============================================================
   统一审阅中心 ReviewCenter / DiffViewer（P2）
   - AI 改动审阅、逐段审阅、Git 只读 diff、Git 范围 AI 审查共用同一 DOM / 编辑器 / 状态机
   - 接受 / 拒绝 / 全部接受 / 全部拒绝（确认）/ 摘要折叠 / 批注锚点 / 过期快照与失败重试
   ============================================================ */
/* Phase 4B：审阅中心按分组实例化。每个分组一份 DOM（左组沿用原 ID，右组克隆后以 data-rcid 映射），
   视图状态按 gid 分开；审阅队列 / 队列下标仍是会话级共享状态。 */
const RC_VIEW_KEYS = ['open', 'surface', 'mode', 'seq', 'ctx', 'expand', 'hunkIdx', 'editor', 'model', 'doc', 'diffView', 'patchView', 'lastPath', 'renderMode', 'git', 'summary',
  'retry', 'summaryRetry', 'annos', 'annosPath', 'annosOpen', 'aiBusy', 'busy', 'diffCtrl', 'returnFocus', 'state', 'aiSummary'];
function rcNewView() {
  return { open: false, surface: '', mode: 'ai', seq: 0, ctx: 3, expand: 0, hunkIdx: 0, editor: null, model: null, doc: null, diffView: null, patchView: null, lastPath: '', renderMode: '',
    git: null, summary: null, retry: null, summaryRetry: null, annos: [], annosPath: '', annosOpen: false,
    aiBusy: false, busy: false, diffCtrl: null, returnFocus: null, state: null, aiSummary: false };
}
function rcNormGid(gid) {
  const s = String(gid || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return s || 'left';
}
const RC_BASE = { gid: 'left', tipSid: '', tipPanel: '', tipLive: false, tipClosed: false };
const RC_VIEWS = {};
function rcViewOf(gid) {
  const id = rcNormGid(gid);
  if (!RC_VIEWS[id]) RC_VIEWS[id] = rcNewView();
  return RC_VIEWS[id];
}
const RC = new Proxy(RC_BASE, {
  get(t, p) {
    if (p === 'gid') return t.gid || 'left';
    if (p === 'tipSid' || p === 'tipPanel' || p === 'tipLive' || p === 'tipClosed') return t[p];
    return rcViewOf(t.gid)[p];
  },
  set(t, p, v) {
    if (p === 'gid') { t.gid = rcNormGid(v); return true; }
    if (p === 'tipSid' || p === 'tipPanel' || p === 'tipLive' || p === 'tipClosed') { t[p] = v; return true; }
    rcViewOf(t.gid)[p] = v;
    return true;
  },
  has(t, p) { return p === 'gid' || p in rcViewOf(t.gid); },
  ownKeys() { return Array.from(new Set(['gid', ...Object.keys(RC_BASE), ...RC_VIEW_KEYS])); },
  getOwnPropertyDescriptor(t, p) { return { enumerable: true, configurable: true, value: this.get(t, p) }; },
});
function rcSetGroup(gid) { RC_BASE.gid = rcNormGid(gid); return RC_BASE.gid; }
function rcGid() { return RC_BASE.gid || 'left'; }
let ideReviewBusy = false;
let ideReviewSeq = 0;
function diffPerfNow() { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }
function diffPerfMark(name, data) {
  const p = window.__gmDiffPerf;
  if (p && typeof p.mark === 'function') p.mark(name, data);
}

const RC_DOM = {};
function rcDiffId(id) { return id === 'left' ? 'ide-diff' : 'ide-diff-' + rcNormGid(id); }
function rcEnsureGroupDom(gid) {
  const id = rcNormGid(gid);
  if (RC_DOM[id] && RC_DOM[id].isConnected) return RC_DOM[id];
  const wrap = (typeof ideGroupWrap === 'function') ? ideGroupWrap(id) : null;
  if (id === 'left') {
    const left = document.getElementById('ide-diff');
    if (!left) return null;
    RC_DOM.left = left;
    const g = (typeof ideGroup === 'function') ? ideGroup('left') : null;
    const lbar = left.querySelector('.review-bar') || (g && g.reviewBarEl) || null;
    if (g && lbar) g.reviewBarEl = lbar;
    return left;
  }
  if (!wrap) return null;
  let diff = document.getElementById(rcDiffId(id));
  if (!diff) {
    const src = document.getElementById('ide-diff');
    if (!src) return null;
    diff = src.cloneNode(true);
    diff.id = rcDiffId(id);
    diff.classList.add('hidden');
    diff.classList.remove('in-tabsbar');
    diff.removeAttribute('style');
    diff.setAttribute('data-rcid', 'ide-diff');
    // 左组审阅条可能已挂到 tabsbar：克隆时补回干净的 bar
    let bar = diff.querySelector('.review-bar');
    if (!bar) {
      const leftG = (typeof ideGroup === 'function') ? ideGroup('left') : null;
      const srcBar = (leftG && leftG.reviewBarEl && leftG.reviewBarEl.isConnected ? leftG.reviewBarEl : null)
        || document.querySelector('#ide-diff .review-bar') || document.querySelector('#ide-tabs .review-bar, .ide-tabsbar .review-bar');
      if (srcBar) {
        bar = srcBar.cloneNode(true);
        bar.classList.remove('in-tabsbar', 'more-open');
        const cc = diff.querySelector('#review-center');
        if (cc) cc.insertBefore(bar, cc.firstChild); else diff.insertBefore(bar, diff.firstChild);
      }
    }
    diff.querySelectorAll('[id]').forEach((el) => {
      el.setAttribute('data-rcid', el.id);
      el.removeAttribute('id');
    });
    bar = diff.querySelector('.review-bar');
    if (bar) bar.setAttribute('data-rcid', 'review-bar');
    wrap.appendChild(diff);
  }
  RC_DOM[id] = diff;
  const g = (typeof ideGroup === 'function') ? ideGroup(id) : null;
  const lbar = diff.querySelector('.review-bar') || null;
  if (g && lbar) g.reviewBarEl = lbar;
  return diff;
}
function ideReviewRemoveGroup(gid) {
  const id = rcNormGid(gid);
  if (id === 'left') return;
  const diff = RC_DOM[id] || document.getElementById(rcDiffId(id));
  if (diff && diff.parentNode) diff.parentNode.removeChild(diff);
  delete RC_DOM[id];
  const g = (typeof ideGroup === 'function') ? ideGroup(id) : null;
  if (g) g.reviewBarEl = null;
  const v = RC_VIEWS[id];
  if (v) {
    if (v.editor) { try { v.editor.dispose(); } catch (e) { /* 忽略 */ } }
    delete RC_VIEWS[id];
  }
  if (RC_BASE.gid === id) RC_BASE.gid = 'left';
}
function rcEl(id) {
  const gid = rcGid();
  if (gid !== 'left') {
    const dom = RC_DOM[gid] || rcEnsureGroupDom(gid);
    if (dom) {
      const esc = String(id).replace(/"/g, '\\"');
      if (dom.id === id) return dom;
      const wrap = (typeof ideGroupWrap === 'function') ? ideGroupWrap(gid) : null;
      const pane = wrap && wrap.parentElement ? wrap.parentElement : dom.closest('.ide-pane');
      // 审阅条可能已挂到本组 tabsbar（在 pane 内、diff 外），按 pane 范围查 data-rcid
      const el = (pane && pane.querySelector('[data-rcid="' + esc + '"]'))
        || dom.querySelector('[data-rcid="' + esc + '"]');
      if (el) return el;
    }
    // 非分组内节点（review-modal / review-modal-card）仍走全局
  }
  return document.getElementById(id);
}
function rcCenter() { return rcEl('review-center'); }
function rcBarEl() {
  const g = (typeof ideGroup === 'function') ? ideGroup(rcGid()) : null;
  if (g && g.reviewBarEl) return g.reviewBarEl;
  const c = rcCenter();
  return c ? c.querySelector('.review-bar') : null;
}
/* 同步每个分组自己的审阅条：diff 在 IDE 内显示时挂到该组 tabsbar，否则回到自己的 review-center（含 modal）。 */
function ideSyncReviewBars() {
  if (typeof ideGroupsInit !== 'function') return;
  const groups = ideGroupsInit();
  Object.keys(groups).forEach((gid) => {
    const g = groups[gid];
    const wrap = (typeof ideGroupWrap === 'function') ? ideGroupWrap(gid) : null;
    const diff = wrap ? wrap.querySelector('.ide-diff') : null;
    if (!diff) return;
    if (!RC_DOM[gid]) rcEnsureGroupDom(gid);
    try { ideReviewBindGroup(gid); } catch (e) { /* 忽略 */ }
    const center = diff.querySelector('.review-center');
    const bar = (g && g.reviewBarEl && g.reviewBarEl.isConnected ? g.reviewBarEl : null) || (center ? center.querySelector('.review-bar') : null);
    if (!center || !bar) return;
    g.reviewBarEl = bar;
    const tb = wrap.parentElement ? wrap.parentElement.querySelector('.ide-tabsbar') : null;
    const inIde = !!(center.parentElement === diff && !diff.classList.contains('hidden'));
    if (inIde && tb) {
      if (bar.parentElement !== tb) tb.appendChild(bar);
      bar.classList.add('in-tabsbar');
    } else if (bar.parentElement !== center) {
      center.insertBefore(bar, center.firstChild);
      bar.classList.remove('in-tabsbar', 'more-open');
      const mb = bar.querySelector('#ide-review-more-btn, [data-rcid="ide-review-more-btn"]');
      if (mb) mb.setAttribute('aria-expanded', 'false');
    }
  });
}
function rcEsc(s) { return typeof escapeHtml === 'function' ? escapeHtml(String(s)) : String(s); }
function rcBase(p) { const s = String(p || '').replace(/\\/g, '/'); const i = s.lastIndexOf('/'); return i < 0 ? s : s.slice(i + 1); }
function rcShow(id, on) { const b = rcEl(id); if (b) b.classList.toggle('hidden', !on); }
function rcDisable(id, on) { const b = rcEl(id); if (b) b.disabled = !!on; }

/* ---------------- 挂载 / 面板 / 状态条 ---------------- */
function rcCloseMore() {
  const bar = rcBarEl();
  if (bar) bar.classList.remove('more-open');
  const b = rcEl('ide-review-more-btn');
  if (b) b.setAttribute('aria-expanded', 'false');
}
function rcMount(surface) {
  const c = rcCenter();
  if (!c) return;
  const bar = rcBarEl();
  if (surface === 'ide') {
    const host = rcEl('ide-diff');
    if (host && c.parentElement !== host) host.appendChild(c);
    const modal = rcEl('review-modal');
    if (modal) modal.classList.add('hidden');
    c.classList.remove('in-modal');
  } else {
    const host = rcEl('review-modal-card');
    if (host && c.parentElement !== host) host.appendChild(c);
    c.classList.add('in-modal');
  }
  if (bar && bar.parentElement !== c) {
    c.insertBefore(bar, c.firstChild);
    bar.classList.remove('in-tabsbar');
    rcCloseMore();
  }
  c.dataset.surface = surface;
  if (typeof ideSyncSurface === 'function') ideSyncSurface();
}
function rcState(kind, text, actions) {
  const el = rcEl('ide-review-state');
  RC.state = kind ? { kind: kind, text: text || '' } : null;
  if (!el) return;
  if (!kind) { el.className = 'review-state hidden'; el.innerHTML = ''; return; }
  el.className = 'review-state ' + (kind === 'error' ? 'error' : kind === 'loading' ? 'loading' : 'info');
  el.innerHTML = '<span class="review-state-text"></span>';
  el.querySelector('.review-state-text').textContent = text || '';
  (actions || []).forEach((a) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'review-btn' + (a.primary ? ' primary' : '');
    b.textContent = a.label; b.dataset.rcAction = a.id;
    el.appendChild(b);
  });
}
function rcSummaryClear() {
  const box = rcEl('ide-review-ai');
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
  RC.aiSummary = false;
}
function rcSummaryFold(force) {
  const box = rcEl('ide-review-ai');
  if (!box || !box.childElementCount) return;
  const collapsed = typeof force === 'boolean' ? force : !box.classList.contains('collapsed');
  box.classList.toggle('collapsed', collapsed);
  const btn = box.querySelector('[data-rc-action="summary-fold"]');
  if (btn) { btn.textContent = collapsed ? '⌄' : '⌃'; btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true'); }
  const main = rcEl('ide-review-ai-btn');
  if (main) main.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
}
function ideReviewAiDraw(box, bodyHtml, metaText, cls) {
  if (!box) return;
  box.innerHTML = '<div class="ide-review-ai-head"><span class="ide-review-ai-title">AI 摘要</span>'
    + '<span class="ide-review-ai-meta"></span>'
    + '<button type="button" class="ico-btn" data-rc-action="summary-fold" title="折叠 / 展开" aria-expanded="true">⌃</button>'
    + '<button type="button" class="ico-btn" data-rc-action="summary-close" title="收起">✕</button></div>'
    + '<div class="ide-review-ai-body ' + (cls || '') + '"></div>';
  box.querySelector('.ide-review-ai-meta').textContent = metaText || '';
  box.querySelector('.ide-review-ai-body').innerHTML = bodyHtml || '';
  box.classList.remove('hidden', 'collapsed');
  if (cls && cls.indexOf('work-preview-md') >= 0 && window.enhanceRichMedia) {
    try { window.enhanceRichMedia(box); } catch (e) { /* 忽略 */ }
  }
  RC.aiSummary = true;
}
function ideReviewAiMarkdown(r) {
  const md = ['**摘要**：' + ((r && r.summary) || '（模型没有返回摘要）')];
  const risks = (r && r.risks) || [];
  if (risks.length) { md.push('**风险 / 待确认**'); risks.forEach((x) => md.push('- ' + x)); }
  if (r && r.flow) md.push('```mermaid\n' + r.flow + '\n```');
  const src = md.join('\n\n');
  const html = (typeof safeRenderMarkdown === 'function') ? safeRenderMarkdown(src) : rcEsc(src);
  const meta = [];
  if (r && r.label) meta.push(r.label);
  if (r && r.files && r.files.length) meta.push(r.files.length + ' 个文件');
  if (r && r.skipped) meta.push('跳过 ' + r.skipped + ' 个');
  if (r && r.truncated) meta.push('diff 已截断');
  return { html: html, meta: meta.join(' · ') };
}

/* ---------------- 单一 DiffViewer（只读 Monaco + 整行装饰） ---------------- */
function rcEditor(M) {
  if (RC.editor) return RC.editor;
  const host = rcEl('ide-diff-editor');
  if (!host) return null;
  RC.editor = M.editor.create(host, {
    automaticLayout: true, readOnly: true, renderLineHighlight: 'none', lineNumbersMinChars: 5, glyphMargin: false,
    folding: false, minimap: { enabled: false }, scrollBeyondLastLine: false, renderOverviewRuler: false, wordWrap: 'off',
    lineNumbers: () => '', theme: typeof ideMonacoThemeName === 'function' ? ideMonacoThemeName() : 'vs',
  });
  RC.editor.onMouseDown((e) => {
    const ln = e.target && e.target.position && e.target.position.lineNumber;
    if (!ln || RC.mode !== 'ai' || !RC.doc || !RC.doc.rows) return;
    const row = RC.doc.rows[ln - 1];
    if (!row || row.cls !== 'dv-gap' || row.hunk == null || row.hunk < 0) return;
    RC.ctx = Math.min(RC.ctx + 20, 200);
    void rcRenderAI({ focusHunk: row.hunk });
  });
  return RC.editor;
}
function rcDestroyLegacyEditor() {
  if (!RC.editor) return;
  try { RC.editor.setModel(null); } catch (e) { /* 忽略 */ }
  try { RC.editor.dispose(); } catch (e) { /* 忽略 */ }
  RC.editor = null;
  const host = rcEl('ide-diff-editor');
  if (host) { try { host.replaceChildren(); host.removeAttribute('data-diff-mode'); } catch (e) { /* 忽略 */ } }
}
function rcDisposeModel() {
  if (RC.diffView) { try { RC.diffView.dispose(); } catch (e) { /* 忽略 */ } RC.diffView = null; }
  if (RC.patchView) { try { RC.patchView.dispose(); } catch (e) { /* 忽略 */ } RC.patchView = null; }
  if (RC.editor) { try { RC.editor.setModel(null); } catch (e) { /* 忽略 */ } }
  if (RC.model) { try { RC.model.dispose(); } catch (e) { /* 忽略 */ } }
  RC.model = null; RC.doc = null;
}
function rcRevealLine(ln) {
  const line = Number(ln) || 0;
  if (!line) return;
  if (RC.diffView && typeof RC.diffView.revealLine === 'function') { RC.diffView.revealLine(line); return; }
  if (RC.editor) { try { RC.editor.revealLineInCenter(line); RC.editor.setPosition({ lineNumber: line, column: 1 }); } catch (e) { /* 忽略 */ } }
}
function rcEffectiveCtx() {
  return Math.max(0, Math.min(500, (Number(RC.ctx) || 0) + (Number(RC.expand) || 0)));
}
function rcViewPrefs() {
  const st = window.GMIDE && GMIDE.reviewStore;
  return st && typeof st.prefs === 'function' ? st.prefs() : { side: 'auto', ignoreWhitespace: false };
}
function rcFlag(name) {
  const f = window.GMIDE && GMIDE.flags;
  return !f || f[name] !== false;
}
function rcStore() { return (window.GMIDE && GMIDE.reviewStore) || null; }
function rcStoreTouch(reason) {
  const s = rcStore();
  if (s && typeof s.touch === 'function') { try { s.touch(reason); } catch (e) { /* 忽略 */ } }
}
async function rcShowDoc(doc, path, opt) {
  const o = opt || {};
  const M = state.ideMonaco || (typeof loadMonaco === 'function' ? await loadMonaco() : null);
  if (!M) throw new Error('编辑器未加载，无法显示 diff');
  const host = rcEl('ide-diff-editor');
  const hadDiff = !!RC.diffView;
  rcDisposeModel();
  if (hadDiff && host) { try { host.replaceChildren(); host.removeAttribute('data-diff-mode'); } catch (e) { /* 忽略 */ } }
  RC.renderMode = o.expired ? 'expired' : 'legacy';
  if (RC.editor) { try { RC.editor.setModel(null); } catch (e) { /* 忽略 */ } }
  const ed = rcEditor(M);
  if (!ed) throw new Error('diff 查看器尚未挂载');
  RC.doc = doc;
  const scheme = o.scheme || (o.expired ? 'review' : 'review');
  const tApply = diffPerfNow();
  const applied = GMIDE.diff.apply(M, ed, doc, {
    lang: o.lang || (typeof ideLangOf === 'function' ? ideLangOf(path || '') : 'plaintext'),
    scheme: scheme, path: path || '', query: o.query || ('rc-' + (++ideReviewSeq)),
    theme: typeof ideMonacoThemeName === 'function' ? ideMonacoThemeName() : 'vs',
    lineNumbers: o.lineNumbers !== undefined ? o.lineNumbers !== false : !o.expired,
    oldDecos: [],
  });
  if (applied) {
    RC.model = applied.model;
    diffPerfMark('diff.render', {
      ms: +(diffPerfNow() - tApply).toFixed(1), rows: (doc.rows || []).length,
      chars: String(doc.text || '').length, path: path || '',
    });
  }
  if (o.focusLine && ed.revealLineInCenter) { try { ed.revealLineInCenter(o.focusLine); } catch (e) { /* 忽略 */ } }
  try { ed.setScrollTop(o.scrollTop || 0); ed.focus(); } catch (e) { /* 忽略 */ }
}
/** 改动已被外部删除 / 还原时 old/new 相同且无 hunk：不能当正常 monaco-diff 画成空白编辑器。 */
function rcIsEmptyDiffDoc(doc) {
  if (!doc || doc.binary) return false;
  const mode = String(doc.render_mode || 'monaco-diff');
  if (mode !== 'monaco-diff' || doc.eol_changed) return false;
  const st = doc.stats || {};
  const hunks = Array.isArray(doc.hunks) ? doc.hunks : [];
  return !hunks.length && !Number(st.adds) && !Number(st.dels);
}
/** Phase 2A：用 DiffDocument 渲染（monaco-diff 走 Monaco DiffEditor；hunks/summary/binary 降级合成视图）。 */
async function rcShowDiffDocument(doc, path, opt) {
  const o = opt || {};
  const M = state.ideMonaco || (typeof loadMonaco === 'function' ? await loadMonaco() : null);
  if (!M) throw new Error('编辑器未加载，无法显示 diff');
  const host = rcEl('ide-diff-editor');
  if (!host) throw new Error('diff 查看器尚未挂载');
  const theme = typeof ideMonacoThemeName === 'function' ? ideMonacoThemeName() : 'vs';
  const lang = typeof ideLangOf === 'function' ? ideLangOf(path || '') : (doc.language || 'plaintext');
  const mode = String(doc.render_mode || 'monaco-diff');
  const prefs = rcViewPrefs();
  rcDisposeModel();
  if (rcIsEmptyDiffDoc(doc)) {
    const pdoc = (window.GMIDE && GMIDE.diffViewer && GMIDE.diffViewer.emptyDoc)
      ? GMIDE.diffViewer.emptyDoc(doc)
      : { rows: [{ text: '没有可显示的差异', cls: 'dv-gap', no: '', hunk: -1 }], text: '没有可显示的差异', hunkAt: [] };
    await rcShowDoc(pdoc, path, Object.assign({}, o, { expired: true, lineNumbers: false }));
    RC.renderMode = 'empty';
    return 'empty';
  }
  if (mode === 'monaco-diff' && doc.old_text !== undefined && rcFlag('diffViewerV2')
      && window.GMIDE && GMIDE.diffViewer) {
    if (RC.editor) rcDestroyLegacyEditor();
    try { host.replaceChildren(); } catch (e) { /* 忽略 */ }
    const tApply = diffPerfNow();
    const h = GMIDE.diffViewer.open(M, host, doc, {
      path: path, lang: lang, theme: theme, side: prefs.side, ignoreWhitespace: !!prefs.ignoreWhitespace,
    });
    RC.diffView = h;
    const hunkAt = [];
    (Array.isArray(doc.hunks) ? doc.hunks : []).forEach((hk, i) => {
      const hi = (hk && hk.index != null) ? Number(hk.index) : i;
      hunkAt[hi] = Number(hk && hk.new_start) || 1;
    });
    RC.doc = { rows: [], text: '', hunkAt: hunkAt, diffDocument: doc, v2: true };
    RC.renderMode = 'monaco-diff';
    diffPerfMark('diff.render', {
      ms: +(diffPerfNow() - tApply).toFixed(1), rows: (doc.hunks || []).length,
      chars: String(doc.old_text || '').length + String(doc.new_text || '').length, path: path || '', mode: 'monaco-diff',
    });
    if (o.scrollTop) { try { h.setScrollTop(o.scrollTop); } catch (e) { /* 忽略 */ } }
    if (o.focusLine) { try { h.revealLine(o.focusLine); } catch (e) { /* 忽略 */ } }
    return 'monaco-diff';
  }
  if (mode === 'hunks') {
    const compat = (window.GMIDE && GMIDE.diffViewer)
      ? GMIDE.diffViewer.compatDocForHunks(doc)
      : GMIDE.diff.makeDoc(doc);
    await rcShowDoc(compat, path, Object.assign({}, o, { lineNumbers: o.lineNumbers !== false }));
    RC.renderMode = 'hunks';
    return 'hunks';
  }
  if (mode === 'summary' || mode === 'binary' || doc.binary) {
    const isBin = mode === 'binary' || !!doc.binary;
    const pdoc = (window.GMIDE && GMIDE.diffViewer)
      ? (isBin ? GMIDE.diffViewer.binaryDoc(doc) : GMIDE.diffViewer.summaryDoc(doc))
      : { rows: [{ text: isBin ? '二进制文件' : '仅返回统计摘要', cls: 'dv-gap', no: '', hunk: -1 }], text: isBin ? '二进制文件' : '仅返回统计摘要', hunkAt: [] };
    await rcShowDoc(pdoc, path, Object.assign({}, o, { expired: true, lineNumbers: false }));
    RC.renderMode = isBin ? 'binary' : 'summary';
    return isBin ? 'binary' : 'summary';
  }
  const compat = GMIDE.diff.makeDoc(doc);
  await rcShowDoc(compat, path, o);
  RC.renderMode = 'legacy';
  return 'legacy';
}
function rcRenderDiffTools(it) {
  const box = rcEl('ide-diff-tools');
  if (!box) return;
  const hasHunks = !!(RC.doc && RC.doc.hunkAt && RC.doc.hunkAt.filter(Boolean).length);
  const show = RC.mode === 'ai' && !!it && !it.expired && (!!RC.diffView || hasHunks);
  box.classList.toggle('hidden', !show);
  if (!show) return;
  const prefs = rcViewPrefs();
  const side = rcEl('ide-diff-side');
  if (side) {
    side.textContent = '布局：' + (prefs.side === 'split' ? '并排' : (prefs.side === 'unified' ? '单栏' : '自动'));
    side.setAttribute('aria-pressed', prefs.side === 'split' ? 'true' : 'false');
    side.disabled = !RC.diffView;
  }
  const ws = rcEl('ide-diff-ws');
  if (ws) {
    ws.setAttribute('aria-pressed', prefs.ignoreWhitespace ? 'true' : 'false');
    ws.disabled = false;
  }
  const ex = rcEl('ide-diff-expand');
  if (ex) {
    ex.textContent = RC.expand ? ('已展开 +' + RC.expand + ' 行') : '展开上下文';
    ex.disabled = RC.expand >= 500;
  }
}

/* ---------------- 头部 / 批注锚点 ---------------- */
function rcQueue() { return state.ideReview || []; }
function rcActiveItem() { return rcQueue()[state.ideReviewIdx] || null; }
function rcItemStatus(it) {
  const tokens = (it && it.tokens) || [];
  if (!tokens.length) return 'undone';
  const settled = state.ideSettledTokens || {};
  const states = tokens.map((t) => settled[t]);
  if (states.every((s) => s === 'accepted')) return 'accepted';
  if (states.every((s) => s === 'undone')) return 'undone';
  return 'pending';
}
function rcQueueItems() {
  const cur = state.sessions.current;
  const out = [];
  const seen = new Set();
  [...(state.ideReview || []), ...(state.ideReviewPending || [])].forEach((it) => {
    if (!it || seen.has(it)) return;
    seen.add(it);
    if (it.sid && cur && it.sid !== cur) return;
    if (rcItemStatus(it) !== 'pending') return;
    out.push(it);
  });
  return out;
}
function rcPendingTokens(items) {
  const out = [];
  (items || rcQueueItems()).forEach((it) => {
    if (it.expired) return;
    (it.tokens || []).forEach((t) => { if (!(state.ideSettledTokens || {})[t] && out.indexOf(t) < 0) out.push(t); });
  });
  return out;
}
function rcHeader() {
  const mode = RC.mode;
  const title = rcEl('ide-review-title');
  const file = rcEl('ide-review-file');
  const idx = rcEl('ide-review-idx');
  const badge = rcEl('ide-review-mode');
  const c = rcCenter();
  if (c) c.classList.toggle('summary-only', mode === 'git-review');
  const hideList = ['ide-review-ai-btn', 'ide-review-prev', 'ide-review-next', 'ide-review-open-ide', 'ide-review-keep', 'ide-review-undo', 'ide-review-accept-all', 'ide-review-reject-all', 'ide-review-annos-btn'];
  if (mode === 'ai') {
    const list = rcQueue(), it = rcActiveItem();
    if (title) title.textContent = '变更审阅';
    if (file) file.textContent = it ? it.path : '';
    if (idx) idx.textContent = list.length ? ((state.ideReviewIdx + 1) + ' / ' + list.length) : '';
    if (badge) badge.classList.add('hidden');
    hideList.forEach((id) => rcShow(id, true));
    rcShow('ide-review-annos-btn', !!it && RC.annosPath === it.path && RC.annos.length > 0);
    rcDisable('ide-review-prev', state.ideReviewIdx <= 0);
    rcDisable('ide-review-next', state.ideReviewIdx >= list.length - 1);
    rcDisable('ide-review-keep', !it || ideReviewBusy);
    rcDisable('ide-review-undo', !it || !!it.expired || ideReviewBusy);
    const all = rcPendingTokens();
    rcDisable('ide-review-accept-all', !all.length || ideReviewBusy);
    rcDisable('ide-review-reject-all', !all.length || ideReviewBusy);
    const keepAll = rcEl('ide-review-accept-all'), rejectAll = rcEl('ide-review-reject-all');
    if (keepAll) keepAll.title = '接受当前会话全部待审阅改动（' + all.length + ' 处）';
    if (rejectAll) rejectAll.title = '拒绝当前会话全部待审阅改动（' + all.length + ' 处，需要确认）';
  } else if (mode === 'git') {
    if (title) title.textContent = (RC.git && RC.git.title) || 'Git 改动';
    if (file) file.textContent = RC.git ? (RC.git.path || '') : '';
    if (idx) idx.textContent = RC.git ? (RC.git.stat || '') : '';
    if (badge) { badge.textContent = '只读'; badge.classList.remove('hidden'); }
    ['ide-review-ai-btn', 'ide-review-prev', 'ide-review-next', 'ide-review-keep', 'ide-review-undo', 'ide-review-accept-all', 'ide-review-reject-all'].forEach((id) => rcShow(id, false));
    rcShow('ide-review-open-ide', !!(RC.git && RC.git.path));
    rcShow('ide-review-annos-btn', !!(RC.git && RC.git.path && RC.annosPath === RC.git.path && RC.annos.length > 0));
  } else {
    if (title) title.textContent = 'AI 审查';
    if (file) file.textContent = RC.summary ? (RC.summary.title || '') : '';
    if (idx) idx.textContent = RC.summary ? (RC.summary.meta || '') : '';
    if (badge) { badge.textContent = 'AI'; badge.classList.remove('hidden'); }
    hideList.forEach((id) => rcShow(id, false));
  }
}
async function rcLoadAnnos(path) {
  RC.annos = []; RC.annosPath = path || ''; RC.annosOpen = false;
  if (path && typeof AnnoKit !== 'undefined') {
    try {
      const r = await AnnoKit.list('doc', { session_id: state.sessions.current, path: path });
      if (RC.annosPath !== path) return;
      RC.annos = (r && r.ok && r.items) || [];
    } catch (e) { RC.annos = []; }
  }
  rcRenderAnnos(); rcHeader();
}
function rcRenderAnnos() {
  const btn = rcEl('ide-review-annos-btn');
  if (btn) {
    btn.textContent = '批注 ' + RC.annos.length;
    btn.classList.toggle('active', RC.annosOpen);
    btn.classList.toggle('hidden', !RC.annos.length || RC.mode === 'git-review');
  }
  const box = rcEl('ide-review-annos');
  if (!box) return;
  const show = RC.annosOpen && RC.annos.length > 0 && RC.mode !== 'git-review';
  box.classList.toggle('hidden', !show);
  box.innerHTML = '';
  if (!show) return;
  const head = document.createElement('div');
  head.className = 'review-annos-head';
  head.innerHTML = '<span>批注锚点（当前文件）</span><button type="button" class="ico-btn" data-rc-action="annos-close" title="关闭">✕</button>';
  box.appendChild(head);
  RC.annos.forEach((a) => {
    const anc = a.anchor || a;
    const s = Math.max(1, Number(anc.line_start || a.line_start || 1));
    const e = Math.max(s, Number(anc.line_end || a.line_end || s));
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'review-anno-item';
    b.dataset.rcAction = 'anno-jump'; b.dataset.line = String(s);
    b.textContent = '第 ' + s + (e > s ? '–' + e : '') + ' 行 · ' + String(a.comment || a.quote || '高亮').slice(0, 90);
    box.appendChild(b);
  });
}
function rcCurrentPath() {
  if (RC.mode === 'ai') return (rcActiveItem() || {}).path || '';
  if (RC.mode === 'git') return (RC.git && RC.git.path) || '';
  return '';
}
function rcJumpAnno(line) {
  if (RC.diffView) { rcRevealLine(line); return; }
  if (RC.doc && RC.doc.rows) {
    const i = RC.doc.rows.findIndex((r) => String(r.no) === String(line));
    if (i >= 0 && RC.editor) {
      try { RC.editor.revealLineInCenter(i + 1); RC.editor.setPosition({ lineNumber: i + 1, column: 1 }); } catch (e) { /* 忽略 */ }
      return;
    }
  }
  const path = rcCurrentPath();
  if (!path) return;
  ideReviewClose();
  const go = () => {
    if (typeof openIdeFile !== 'function') return;
    openIdeFile(path).then(() => {
      if (typeof ideSwitchSide === 'function') ideSwitchSide('annos');
      const ed = state.ideEditor;
      if (ed) { ed.revealLineInCenter(line); ed.setPosition({ lineNumber: line, column: 1 }); ed.focus(); }
    }).catch(() => {});
  };
  if (state.uiMode !== 'ide' && typeof setUiMode === 'function') setUiMode('ide').then(go);
  else go();
}

/* ---------------- 逐段（hunk）审阅与导航 ---------------- */
function rcHideHunkBar() {
  const bar = rcEl('ide-hunk-bar');
  if (bar) { bar.innerHTML = ''; bar.classList.add('hidden'); }
}
function rcMarkHunkActive() {
  const bar = rcEl('ide-hunk-bar');
  if (!bar) return;
  bar.querySelectorAll('.hunk-chip').forEach((chip) => {
    chip.classList.toggle('active', Number(chip.dataset.hi) === RC.hunkIdx);
  });
}
function rcRenderHunkBar(it, doc, readOnly) {
  const bar = rcEl('ide-hunk-bar');
  if (!bar) return;
  const hunkAt = (doc && doc.hunkAt) || [];
  const entries = [];
  hunkAt.forEach((ln, hi) => {
    if (!ln) return;
    if (!readOnly && it && it.kept && it.kept[hi]) return;
    entries.push({ hi: hi, line: ln, n: entries.length + 1 });
  });
  bar.innerHTML = '';
  bar.classList.toggle('hidden', !entries.length);
  if (!entries.length) return;
  const label = document.createElement('span');
  label.className = 'hunk-bar-label';
  label.textContent = readOnly ? ('改动段 ' + entries.length) : '改动段';
  const prev = document.createElement('button');
  prev.type = 'button'; prev.className = 'hunk-step'; prev.textContent = '‹'; prev.title = '上一处（Shift+F7）'; prev.dataset.rcAction = 'hunk-prev';
  const next = document.createElement('button');
  next.type = 'button'; next.className = 'hunk-step'; next.textContent = '›'; next.title = '下一处（F7）'; next.dataset.rcAction = 'hunk-next';
  bar.append(label, prev, next);
  entries.forEach((x) => {
    const chip = document.createElement('span');
    chip.className = 'hunk-chip';
    chip.dataset.hi = String(x.hi);
    const name = document.createElement('button');
    name.type = 'button'; name.className = 'hunk-chip-name';
    name.textContent = '第 ' + x.n + ' 段'; name.title = '定位到这一段';
    name.dataset.rcAction = 'hunk-jump'; name.dataset.line = String(x.line);
    chip.appendChild(name);
    if (!readOnly && it) {
      const keep = document.createElement('button');
      keep.type = 'button'; keep.className = 'hunk-keep'; keep.textContent = '接受';
      keep.dataset.rcAction = 'hunk-keep'; keep.dataset.hi = String(x.hi);
      const und = document.createElement('button');
      und.type = 'button'; und.className = 'hunk-undo'; und.textContent = '拒绝';
      und.dataset.rcAction = 'hunk-undo'; und.dataset.hi = String(x.hi);
      chip.append(keep, und);
    }
    bar.appendChild(chip);
  });
  RC.hunkIdx = Math.max(0, Math.min(RC.hunkIdx, Math.max(0, hunkAt.length - 1)));
  rcMarkHunkActive();
}
function rcStepHunk(delta) {
  const arr = (RC.doc && RC.doc.hunkAt ? RC.doc.hunkAt : []).filter(Boolean);
  if (!arr.length) return;
  let next = RC.hunkIdx + delta;
  if (next < 0) next = 0;
  if (next >= arr.length) next = arr.length - 1;
  RC.hunkIdx = next;
  const ln = arr[next];
  if (ln) rcRevealLine(ln);
  rcMarkHunkActive();
  const chip = rcEl('ide-hunk-bar') && rcEl('ide-hunk-bar').querySelector('.hunk-chip.active');
  if (chip && chip.scrollIntoView) { try { chip.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) { /* 忽略 */ } }
}

/* ---------------- 打开 / 关闭中心 ---------------- */
function rcOpenSurface(surface) {
  // IDE 面板是惰性挂载的（#review-center 在 <template id="tpl-ide-panel"> 里）：
  // Solo 冷启动后直接点「查看变更」时，先挂载面板，否则弹窗卡片会是空的。
  if (typeof ensurePanelMounted === 'function') ensurePanelMounted('ide-panel');
  // 面板首次挂载晚于 init 里的绑定时机：补一次绑定，保证弹窗按钮 / 键盘快捷键有事件。
  if (typeof ideReviewBindUI === 'function') ideReviewBindUI();
  // Solo 弹窗是全局唯一审阅面：固定用 left 组的原始 DOM，避免活动组是右栏克隆组时 rcEl 找不到弹窗里的节点。
  if (typeof state !== 'undefined') rcSetGroup(surface === 'modal' ? 'left' : (state.ideActiveGroup || 'left'));
  rcEnsureGroupDom(rcGid());
  if (!RC.open) {
    const a = document.activeElement;
    RC.returnFocus = (a && a !== document.body && !(a.closest && a.closest('#review-center, #review-modal, #ide-diff, .ide-diff, .monaco-editor'))) ? a : null;
  }
  RC.surface = surface; RC.open = true; state.ideReviewSurface = surface;
  if (surface === 'ide') {
    if (typeof ideShowView === 'function') ideShowView('diff');
    rcMount('ide');
  } else {
    rcMount('modal');
    const modal = rcEl('review-modal');
    if (modal) {
      if (typeof showWithAnim === 'function') showWithAnim(modal);
      else modal.classList.remove('hidden');
    }
    setTimeout(() => { const k = rcEl('ide-review-keep'); if (k) k.focus(); }, 30);
  }
}
function ideReviewSurfaceForShow() { return state.uiMode === 'ide' ? 'ide' : 'modal'; }
function ideReviewClose(opts) {
  const o = opts || {};
  const surface = RC.surface;
  RC.open = false; RC.surface = ''; RC.seq += 1; state.ideReviewSurface = '';
  rcCloseMore();
  rcState(null); rcHideHunkBar(); rcSummaryClear(); rcRenderDiffTools(null);
  RC.expand = 0; RC.lastPath = '';
  RC.annosOpen = false; rcRenderAnnos();
  if (surface === 'modal') {
    const modal = rcEl('review-modal');
    if (modal) {
      if (typeof hideWithAnim === 'function') hideWithAnim(modal);
      else modal.classList.add('hidden');
    }
    const c = rcCenter(), host = rcEl('ide-diff');
    if (c && host) host.appendChild(c);
  } else if (state.uiMode === 'ide' && !o.keepView) {
    if (typeof ideShowView === 'function') ideShowView('editor');
  }
  const back = RC.returnFocus;
  RC.returnFocus = null;
  if (o.restoreFocus !== false && back && back.isConnected && !(back.closest && back.closest('.hidden'))) {
    try { back.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
  }
  RC.mode = 'ai'; RC.git = null; RC.summary = null;
  rcHeader();
}

/* ---------------- AI 审阅渲染 / 接受 / 拒绝 ---------------- */
async function rcRenderExpired(it, why) {
  const text = '这条改动的「改动前快照」已经过期，无法再显示 diff，也无法撤销。\n文件本身没有被回滚，磁盘上仍是改完后的内容。'
    + (why ? '\n\n原因：' + why : '') + '\n\n点「保留」把它从审阅队列里移除即可（不会改动文件）。';
  try {
    await rcShowDoc({ rows: [{ text: text, cls: '' }], text: text, hunkAt: [] }, it.path, {
      expired: true, query: 'expired-' + (++ideReviewSeq),
    });
  } catch (e) { /* 忽略 */ }
  rcHideHunkBar();
  rcRenderDiffTools(null);
  rcState('error', '快照已过期：无法查看 diff / 撤销；可重试、查看文件或保留并移出队列。', [
    { id: 'rc-retry', label: '重试', primary: true }, { id: 'rc-open-file', label: '查看文件' }, { id: 'rc-keep-expired', label: '保留并移出' },
  ]);
  rcHeader();
}
async function rcRenderAI(opts) {
  const o = opts || {};
  const it = rcActiveItem();
  if (!it) return;
  const tPerf = diffPerfNow();
  const seq = ++RC.seq;
  RC.mode = 'ai'; RC.git = null; RC.summary = null;
  const prevPath = RC.lastPath || '';
  const keepScroll = o.scrollTop != null ? Number(o.scrollTop)
    : (o.preserveScroll !== false && prevPath === it.path
      ? (RC.diffView ? RC.diffView.getScrollTop() : (RC.editor ? (function () { try { return RC.editor.getScrollTop(); } catch (e) { return 0; } })() : 0))
      : 0);
  rcHeader();
  rcRenderDiffTools(null);
  rcState('loading', '正在读取改动…');
  RC.retry = () => rcRenderAI(Object.assign({}, o, { scrollTop: keepScroll }));
  if (RC.diffCtrl) { try { RC.diffCtrl.abort(); } catch (e) { /* 忽略 */ } }
  const ctrl = new AbortController();
  RC.diffCtrl = ctrl;
  const sid = it.sid || state.sessions.current;
  const prefs = rcViewPrefs();
  const ctxEff = rcEffectiveCtx();
  let r = null;
  let v2 = false;
  let v2Code = '';
  let v2Status = 0;
  if (rcFlag('diffViewerV2') && rcFlag('changeStoreV2')) {
    const qs = 'session_id=' + encodeURIComponent(String(sid)) + '&undo=' + encodeURIComponent(String(it.baseToken || ''))
      + '&path=' + encodeURIComponent(String(it.path || '')) + '&context=' + encodeURIComponent(String(RC.ctx))
      + '&expand=' + encodeURIComponent(String(RC.expand || 0)) + (prefs.ignoreWhitespace ? '&ignore_whitespace=1' : '')
      + '&live=1&dispositions=1';
    try {
      const res = await api('/api/changes/diff?' + qs, null, { method: 'GET', signal: ctrl.signal });
      if (res && res.ok) { r = res; v2 = true; }
    } catch (e) {
      if (seq !== RC.seq || ctrl.signal.aborted) return;
      const msg = (e && e.message) || String(e);
      const body = e && e.body && typeof e.body === 'object' ? e.body : null;
      v2Code = String((e && e.code) || (body && body.code) || '');
      v2Status = Number((e && e.status) || 0);
      const fb = v2Code === 'REVIEW_V2_DISABLED' || v2Code === 'CHANGE_NOT_FOUND' || v2Code === 'NOT_FOUND'
        || (v2Status === 404 && v2Code === '');
      if (!fb) {
        if (v2Status === 410 || v2Code === 'EXPIRED' || v2Code === 'SNAPSHOT_MISSING') {
          it.expired = true;
          RC.retry = () => rcRenderAI(Object.assign({}, o, { scrollTop: keepScroll }));
          await rcRenderExpired(it, msg);
          return;
        }
        if (v2Status === 403 || v2Code === 'SECRET_DENIED') {
          diffPerfMark('diff.error', { ms: +(diffPerfNow() - tPerf).toFixed(1), path: it.path, kind: 'secret' });
        }
        rcState('error', '读取改动失败：' + msg, [
          { id: 'rc-retry', label: '重试', primary: true }, { id: 'rc-open-file', label: '查看文件' }, { id: 'rc-dismiss', label: '关闭提示' },
        ]);
        return;
      }
    }
  }
  if (!v2) {
    try {
      r = await api('/api/sandbox/diff', {
        session_id: sid, undo: it.baseToken, path: it.path, context: ctxEff,
      }, { signal: ctrl.signal });
    } catch (e) {
      if (seq !== RC.seq || ctrl.signal.aborted) return;
      const msg = (e && e.message) || String(e);
      if (/二进制|过大|密钥/.test(msg)) {
        diffPerfMark('diff.error', {
          ms: +(diffPerfNow() - tPerf).toFixed(1), path: it.path,
          kind: /二进制/.test(msg) ? 'binary' : (/过大/.test(msg) ? 'too_large' : 'secret'),
        });
      }
      if (/原始内容|已撤销|超出保留|过期|找不到|404/.test(msg)) {
        it.expired = true;
        RC.retry = () => rcRenderAI(Object.assign({}, o, { scrollTop: keepScroll }));
        await rcRenderExpired(it, msg);
        return;
      }
      rcState('error', '读取改动失败：' + msg, [
        { id: 'rc-retry', label: '重试', primary: true }, { id: 'rc-open-file', label: '查看文件' }, { id: 'rc-dismiss', label: '关闭提示' },
      ]);
      return;
    }
  }
  if (RC.diffCtrl === ctrl) RC.diffCtrl = null;
  if (seq !== RC.seq) return;
  const tFetched = diffPerfNow();
  if (!r || !r.ok) {
    it.expired = true;
    RC.retry = () => rcRenderAI(Object.assign({}, o, { scrollTop: keepScroll }));
    await rcRenderExpired(it, (r && r.error) || '');
    return;
  }
  it.expired = false;
  it.noEffect = false;
  if (v2) {
    const store = rcStore();
    if (store && typeof store.applyDiffMeta === 'function') { try { store.applyDiffMeta(it, r); } catch (e) { /* 忽略 */ } }
    it.newSha = r.new_sha || '';
    it.adds = Number((r.stats && r.stats.adds) || 0);
    it.dels = Number((r.stats && r.stats.dels) || 0);
    it.kept = {};
    (Array.isArray(r.hunks) ? r.hunks : []).forEach((h, i) => {
      const hi = (h && h.index != null) ? Number(h.index) : i;
      if (h && h.disposition === 'accept') it.kept[hi] = true;
    });
  } else {
    it.newSha = r.new_sha || '';
    it.adds = Number(r.adds) || 0;
    it.dels = Number(r.dels) || 0;
  }
  RC.hunkIdx = 0;
  // 若加载期间用户已经触发了错误提示（如批量操作失败），不要被迟到的 diff 结果清掉
  if (!RC.state || RC.state.kind === 'loading' || RC.state.kind === 'info') rcState(null);
  let compatDoc;
  try {
    if (v2) {
      const mode = String(r.render_mode || 'monaco-diff');
      if (mode === 'binary' || r.binary) {
        diffPerfMark('diff.error', { ms: +(diffPerfNow() - tFetched).toFixed(1), path: it.path, kind: 'binary' });
        const msg = (Array.isArray(r.warnings) && r.warnings.length) ? r.warnings.join('；') : '二进制文件不支持文本对比';
        rcState('info', msg, [{ id: 'rc-open-file', label: '在 IDE 查看' }]);
      } else if (rcIsEmptyDiffDoc(r)) {
        diffPerfMark('diff.error', { ms: +(diffPerfNow() - tFetched).toFixed(1), path: it.path, kind: 'empty' });
        const msg = (Array.isArray(r.warnings) && r.warnings.length)
          ? r.warnings.join('；') : '这次改动没有可显示的差异（可能已被删除或还原）';
        it.noEffect = true;
        rcState('info', msg, [
          { id: 'rc-open-file', label: '查看文件' },
          { id: 'rc-keep-expired', label: '保留并移出', primary: true },
        ]);
      } else if (mode === 'summary') {
        diffPerfMark('diff.error', { ms: +(diffPerfNow() - tFetched).toFixed(1), path: it.path, kind: 'too_large' });
        const msg = (Array.isArray(r.warnings) && r.warnings.length) ? r.warnings.join('；') : '文件较大，仅返回统计摘要';
        rcState('info', msg, [{ id: 'rc-open-file', label: '在 IDE 查看' }]);
      }
      await rcShowDiffDocument(r, it.path, {
        query: 'ai-' + (++ideReviewSeq) + '-' + String(it.baseToken || '').slice(-6),
        scrollTop: keepScroll, focusLine: o.focusHunk != null ? (((r.hunks || [])[o.focusHunk] || {}).new_start || 0) : 0,
      });
      compatDoc = RC.doc || { rows: [], text: '', hunkAt: [] };
    } else {
      const doc = GMIDE.diff.makeDoc(r);
      compatDoc = doc;
      await rcShowDoc(doc, it.path, {
        query: 'ai-' + (++ideReviewSeq) + '-' + String(it.baseToken || '').slice(-6),
        scrollTop: keepScroll,
        focusLine: o.focusHunk != null ? doc.hunkAt[o.focusHunk] : 0,
      });
    }
  } catch (e) {
    rcState('error', (e && e.message) || '无法显示 diff', [
      { id: 'rc-retry', label: '重试', primary: true }, { id: 'rc-open-file', label: '查看文件' },
    ]);
    return;
  }
  if (seq !== RC.seq) return;
  RC.lastPath = it.path;
  rcRenderHunkBar(it, compatDoc, false);
  rcRenderDiffTools(it);
  void rcLoadAnnos(it.path);
  if (typeof renderIdeTabs === 'function') renderIdeTabs();
  ideReviewCardRefresh();
  ideReviewTipRefresh();
  const perfRows = v2 ? (Array.isArray(r.hunks) ? r.hunks.length : 0) : ((compatDoc && compatDoc.rows) || []).length;
  const perfChars = v2 ? (String(r.old_text || '').length + String(r.new_text || '').length) : String((compatDoc && compatDoc.text) || '').length;
  diffPerfMark('diff.open', {
    ms: +(diffPerfNow() - tPerf).toFixed(1), fetch_ms: +(tFetched - tPerf).toFixed(1),
    rows: perfRows, chars: perfChars, path: it.path, mode: 'ai',
  });
  rcHeader();
}
async function rcReloadPaths(paths) {
  const list = [...new Set((paths || []).filter(Boolean))];
  for (const p of list) {
    if (typeof ideAnyGroupOpen !== 'function' || !ideAnyGroupOpen(p)) continue;
    if (state.ideDirtyMap && state.ideDirtyMap[p]) {
      if (typeof toast === 'function') toast(rcBase(p) + ' 有未保存修改：保留编辑，未强制重载');
      continue;
    }
    try { if (typeof ideReloadFiles === 'function') await ideReloadFiles([p]); } catch (e) { /* 忽略 */ }
  }
  try { if (typeof renderIdeTabs === 'function') renderIdeTabs(); } catch (e) { /* 忽略 */ }
}
async function rcRevertHunk(it, hi) {
  if (ideReviewBusy || !it) return;
  ideReviewBusy = true; RC.busy = true;
  rcHeader();
  const keepScroll = RC.diffView ? RC.diffView.getScrollTop() : 0;
  RC.retry = () => rcRevertHunk(it, hi);
  const store = rcStore();
  const ctxEff = rcEffectiveCtx();
  try {
    let res;
    if (store && typeof store.rejectHunk === 'function') {
      res = await store.rejectHunk(it, hi, { context: ctxEff });
    } else {
      try {
        const r = await api('/api/sandbox/revert_hunks', {
          session_id: it.sid || state.sessions.current, undo: it.baseToken, path: it.path,
          hunks: [hi], context: ctxEff, sha: it.newSha || '',
        });
        res = (r && r.ok) ? { ok: true, result: r } : { ok: false, error: (r && r.error) || '未知错误', code: (r && r.code) || '' };
      } catch (e) {
        res = { ok: false, error: (e && e.message) || String(e), code: (e && e.code) || '', status: Number((e && e.status) || 0) };
      }
    }
    if (!res || !res.ok) {
      const msg = (res && res.error) || '未知错误';
      const code = (res && res.code) || '';
      const status = Number((res && res.status) || 0);
      if (code === 'EXPIRED' || status === 410 || code === 'SNAPSHOT_MISSING'
          || /原始内容|已撤销|超出保留|过期|找不到/.test(msg)) {
        it.expired = true;
        RC.retry = () => rcRenderAI({ scrollTop: keepScroll });
        await rcRenderExpired(it, msg);
        return;
      }
      rcState('error', '拒绝这一段失败：' + msg, [
        { id: 'rc-retry', label: '重试', primary: true }, { id: 'rc-open-file', label: '查看文件' }, { id: 'rc-dismiss', label: '关闭提示' },
      ]);
      return;
    }
    const r = (res && res.result) || {};
    it.kept = {};
    if (typeof toast === 'function') toast(r.changed ? '已拒绝这一段，其余改动保留' : '这一段没有产生改动');
    await rcReloadPaths([it.path]);
    await rcRenderAI({ preserveScroll: true, scrollTop: keepScroll });
    if ((Number(it.adds) || 0) + (Number(it.dels) || 0) === 0) { rcDrop(it); return; }
    if (typeof ideIntelSchedule === 'function') ideIntelSchedule(state.ideOpen);
  } catch (e) {
    rcState('error', '拒绝这一段失败：' + ((e && e.message) || e), [
      { id: 'rc-retry', label: '重试', primary: true }, { id: 'rc-open-file', label: '查看文件' }, { id: 'rc-dismiss', label: '关闭提示' },
    ]);
  } finally {
    ideReviewBusy = false; RC.busy = false; rcHeader();
  }
}
function rcDrop(it) {
  const list = state.ideReview || [];
  const i = list.indexOf(it);
  if (i >= 0) list.splice(i, 1);
  if (Array.isArray(state.ideReviewPending)) state.ideReviewPending = state.ideReviewPending.filter((x) => x !== it);
  (state.changeCards || []).forEach((c) => { c.items = (c.items || []).filter((x) => x !== it); });
  rcStoreTouch('drop');
  ideUpdateDiffBtn(); ideReviewCardRefresh(); ideReviewTipRefresh();
  if (!list.length) { ideReviewClose(); return; }
  state.ideReviewIdx = Math.min(state.ideReviewIdx, list.length - 1);
  return rcRenderAI();
}
async function ideReviewSettle(action) {
  if (ideReviewBusy) return;
  const list = state.ideReview || [];
  const it = list[state.ideReviewIdx];
  if (!it) return;
  const tokens = (it.tokens || []).slice();
  if (!tokens.length) return;
  const accept = action === 'accept';
  if (it.expired) {
    if (!accept) {
      if (typeof toast === 'function') toast('快照已过期，无法撤销；文件仍是改完后的内容');
      return;
    }
    const st = rcStore();
    if (st && typeof st.ackExpired === 'function') { try { await st.ackExpired(it); } catch (e) { /* 本地移除不阻塞 */ } }
    list.splice(state.ideReviewIdx, 1);
    if (Array.isArray(state.ideReviewPending)) state.ideReviewPending = state.ideReviewPending.filter((x) => x !== it);
    if (state.ideDiffs) delete state.ideDiffs[it.path];
    ideUpdateDiffBtn(); ideReviewCardRefresh(); ideReviewTipRefresh();
    if (!list.length) { ideReviewClose(); if (typeof toast === 'function') toast('已移出审阅队列（快照已过期，文件未改动）'); return; }
    if (typeof toast === 'function') toast('已移出审阅队列（快照已过期，文件未改动）');
    return ideReviewShow(Math.min(state.ideReviewIdx, list.length - 1));
  }
  ideReviewBusy = true; RC.busy = true; rcHeader();
  if (typeof ideProbe === 'function') ideProbe('review.settle.start', { action: action, tokens: tokens.length });
  RC.retry = () => ideReviewSettle(action);
  RC.seq += 1;
  if (RC.diffCtrl) { try { RC.diffCtrl.abort(); } catch (e) { /* 忽略 */ } RC.diffCtrl = null; }
  rcAbortPrefetch();
  const store = rcStore();
  try {
    let res;
    if (store && typeof store.settleItem === 'function') {
      try {
        res = await store.settleItem(it, accept ? 'accept' : 'reject', { context: rcEffectiveCtx() });
      } catch (e) {
        res = { ok: false, error: (e && e.message) || String(e), code: (e && e.code) || '', status: Number((e && e.status) || 0) };
      }
    } else {
      try {
        const r = await api(accept ? '/api/agent/accept' : '/api/agent/undo', {
          session_id: it.sid || state.sessions.current, tokens: tokens,
        });
        res = (r && r.ok) ? { ok: true, result: r } : { ok: false, error: (r && r.error) || '', failed: r && r.failed, code: (r && r.code) || '' };
      } catch (e) {
        res = { ok: false, error: (e && e.message) || String(e), code: (e && e.code) || '', status: Number((e && e.status) || 0) };
      }
    }
    if (!res || !res.ok) {
      rcState('error', (res && res.error) || ((accept ? '接受' : '拒绝') + '失败：快照可能已过期'), [
        { id: 'rc-retry', label: '重试', primary: true }, { id: 'rc-open-file', label: '查看文件' }, { id: 'rc-dismiss', label: '关闭提示' },
      ]);
      return;
    }
    if (Array.isArray(res.failed) && res.failed.length) {
      rcState('error', res.error || '部分快照已过期，整批未改动', [
        { id: 'rc-retry', label: '重试', primary: true }, { id: 'rc-open-file', label: '查看文件' }, { id: 'rc-dismiss', label: '关闭提示' },
      ]);
      return;
    }
    if (store && typeof store.markSettled === 'function') {
      store.markSettled(tokens, accept ? 'accepted' : 'undone');
    } else {
      state.ideSettledTokens = state.ideSettledTokens || {};
      tokens.forEach((t) => { state.ideSettledTokens[t] = accept ? 'accepted' : 'undone'; });
    }
    ideReviewSyncCards(tokens, accept ? '已保留' : '已撤回');
    if (state.ideDiffs) delete state.ideDiffs[it.path];
    const li = list.indexOf(it);
    if (li >= 0) list.splice(li, 1);
    if (typeof ideProbe === 'function') ideProbe('review.settle.end', { action: action, ok: true, tokens: tokens.length });
    if (Array.isArray(state.ideReviewPending)) state.ideReviewPending = state.ideReviewPending.filter((x) => x !== it);
    if (store && typeof store.removeItem === 'function') { try { store.removeItem(it); } catch (e) { /* 忽略 */ } }
    if (!accept) await rcReloadPaths([it.path]);
    ideUpdateDiffBtn(); ideReviewCardRefresh(); ideReviewTipRefresh();
    if (!list.length) {
      ideReviewClose();
      if (typeof toast === 'function') toast(accept ? '已保留这次改动' : '已撤销这次改动');
      return;
    }
    if (typeof toast === 'function') toast(accept ? '已保留这次改动' : '已撤销这次改动');
    await ideReviewShow(Math.min(state.ideReviewIdx, list.length - 1));
  } finally {
    ideReviewBusy = false; RC.busy = false; rcHeader();
  }
}
function ideReviewStep(delta) {
  const list = state.ideReview || [];
  if (list.length < 2) return;
  const next = Math.max(0, Math.min(state.ideReviewIdx + delta, list.length - 1));
  if (next !== state.ideReviewIdx) return ideReviewShow(next);
}
async function rcSettleAllDo(action, items, opts) {
  const o = opts || {};
  const tokens = rcPendingTokens(items);
  const allItems = (items || []).slice();
  if (!tokens.length) {
    if (action === 'accept') {
      // 全部是过期条目：明确移出队列（ack-expired，不改文件）
      const st = rcStore();
      for (const it of allItems) {
        if (st && typeof st.ackExpired === 'function') { try { await st.ackExpired(it); } catch (e) { /* 忽略 */ } }
        [state.ideReview, state.ideReviewPending].forEach((arr) => {
          const i = (arr || []).indexOf(it); if (i >= 0) arr.splice(i, 1);
        });
        if (state.ideDiffs) delete state.ideDiffs[it.path];
      }
      ideUpdateDiffBtn(); ideReviewCardRefresh(); ideReviewTipRefresh();
      if (!(state.ideReview || []).length) ideReviewClose({ keepView: true });
      if (typeof toast === 'function') toast('已移出审阅队列（快照已过期，文件未改动）');
    } else if (typeof toast === 'function') {
      toast('没有可拒绝的改动（快照可能已过期）');
    }
    return;
  }
  ideReviewBusy = true; RC.busy = true; rcHeader();
  if (typeof ideProbe === 'function') ideProbe('review.batch.start', { action: action, tokens: tokens.length });
  RC.retry = () => rcSettleAllDo(action, allItems, o);
  RC.seq += 1;
  if (RC.diffCtrl) { try { RC.diffCtrl.abort(); } catch (e) { /* 忽略 */ } RC.diffCtrl = null; }
  rcAbortPrefetch();
  const accept = action === 'accept';
  const store = rcStore();
  try {
    let res;
    if (store && typeof store.settleBatch === 'function') {
      try {
        res = await store.settleBatch(allItems, accept ? 'accept' : 'reject', { context: rcEffectiveCtx() });
      } catch (e) {
        res = { ok: false, error: (e && e.message) || String(e), code: (e && e.code) || '', status: Number((e && e.status) || 0) };
      }
    } else {
      try {
        const r = await api(accept ? '/api/agent/accept' : '/api/agent/undo', {
          session_id: state.sessions.current, tokens: tokens,
        });
        res = (r && r.ok) ? { ok: true, result: r } : { ok: false, error: (r && r.error) || '', failed: r && r.failed, code: (r && r.code) || '' };
      } catch (e) {
        res = { ok: false, error: (e && e.message) || String(e), code: (e && e.code) || '', status: Number((e && e.status) || 0) };
      }
    }
    if (!res || !res.ok || (Array.isArray(res.failed) && res.failed.length)) {
      rcState('error', (res && res.error) || ((accept ? '全部接受' : '全部拒绝') + '失败：部分快照已过期'), [
        { id: 'rc-retry', label: '重试', primary: true }, { id: 'rc-open-file', label: '查看文件' }, { id: 'rc-dismiss', label: '关闭提示' },
      ]);
      return;
    }
    if (store && typeof store.markSettled === 'function') {
      store.markSettled(tokens, accept ? 'accepted' : 'undone');
    } else {
      state.ideSettledTokens = state.ideSettledTokens || {};
      tokens.forEach((t) => { state.ideSettledTokens[t] = accept ? 'accepted' : 'undone'; });
    }
    const paths = [];
    allItems.forEach((it) => {
      [state.ideReview, state.ideReviewPending].forEach((arr) => {
        const i = (arr || []).indexOf(it); if (i >= 0) arr.splice(i, 1);
      });
      if (it.path) paths.push(it.path);
      if (state.ideDiffs) delete state.ideDiffs[it.path];
    });
    if (!accept) await rcReloadPaths(paths);
    if (typeof ideProbe === 'function') ideProbe('review.batch.end', { action: action, ok: true, tokens: tokens.length });
    ideUpdateDiffBtn(); ideReviewCardRefresh(); ideReviewTipRefresh();
    if (!(state.ideReview || []).length) ideReviewClose({ keepView: !!o.keepView });
    if (typeof toast === 'function') toast(accept ? '已保留全部待审阅改动' : '已撤销全部待审阅改动');
  } finally {
    ideReviewBusy = false; RC.busy = false; rcHeader();
  }
}
function ideReviewSettleAll(action, items, opts) {
  const list = (items && items.length) ? items : rcQueueItems();
  if (!list.length) { if (typeof toast === 'function') toast('没有待处理的改动'); return; }
  if (action === 'undo') {
    const tokens = rcPendingTokens(list);
    const n = list.length;
    const files = new Set(list.map((it) => it.path)).size;
    if (typeof ideChoose === 'function') {
      ideChoose('全部拒绝改动', '将撤销当前会话的 ' + n + ' 个文件 / ' + tokens.length + ' 处改动，磁盘内容会恢复，是否继续？', [
        { label: '全部拒绝', cls: 'danger', run: () => { void rcSettleAllDo('undo', list, opts); } },
        { label: '取消', run: null },
      ]);
      return;
    }
  }
  return rcSettleAllDo(action, list, opts);
}

/* ---------------- 摘要 / Git 范围审查 / Git 只读 diff ---------------- */
async function ideReviewAiSummary() {
  if (RC.aiBusy) return;
  const box = rcEl('ide-review-ai');
  const btn = rcEl('ide-review-ai-btn');
  if (!box) return;
  const list = state.ideReview || [];
  const cur = state.sessions.current;
  const items = list.filter((it) => !it.expired && it.baseToken && (!it.sid || it.sid === cur));
  if (!items.length) { if (typeof toast === 'function') toast('没有可审查的改动（快照可能已过期）'); return; }
  RC.aiBusy = true;
  if (btn) btn.disabled = true;
  ideReviewAiDraw(box, '正在生成 AI 摘要…', '', 'ide-review-ai-load');
  try {
    const r = await api('/api/ide/review', {
      session_id: cur, scope: 'ai', items: items.map((it) => ({ path: it.path, undo: it.baseToken })),
    });
    if (!r || !r.ok) throw new Error((r && r.error) || '生成失败');
    r.skipped = (list.length - items.length) + (Number(r.skipped) || 0);
    const m = ideReviewAiMarkdown(r);
    ideReviewAiDraw(box, m.html, m.meta, 'work-preview-md');
  } catch (e) {
    const msg = rcEsc((e && e.message) || e);
    ideReviewAiDraw(box, '<div class="ide-review-ai-err">' + msg + '</div><button type="button" class="review-btn" data-rc-action="summary-retry">重试</button>', '', '');
    RC.summaryRetry = () => { void ideReviewAiSummary(); };
  } finally {
    RC.aiBusy = false;
    if (btn) btn.disabled = false;
  }
}
function rcSummaryButton() {
  if (RC.mode === 'git-review') { rcSummaryFold(); return; }
  if (RC.mode !== 'ai') return;
  const box = rcEl('ide-review-ai');
  if (!box) return;
  if (!box.childElementCount || box.classList.contains('hidden')) {
    if (box.classList.contains('hidden') && box.childElementCount) { box.classList.remove('hidden'); rcSummaryFold(false); return; }
    void ideReviewAiSummary();
    return;
  }
  if (box.classList.contains('collapsed')) rcSummaryFold(false);
  else rcSummaryFold(true);
}
async function ideGitReview(extra, title) {
  RC.mode = 'git-review'; RC.git = null; RC.doc = null;
  RC.summary = { extra: extra || {}, title: title || '未提交的改动', status: 'loading', meta: '', error: '' };
  rcDisposeModel();
  rcState(null); rcHideHunkBar(); rcRenderDiffTools(null);
  rcOpenSurface('ide');
  rcHeader();
  const box = rcEl('ide-review-ai');
  ideReviewAiDraw(box, '正在生成 AI 审查…', '', 'ide-review-ai-load');
  RC.summaryRetry = () => { void ideGitReview(RC.summary && RC.summary.extra, RC.summary && RC.summary.title); };
  try {
    const r = await api('/api/ide/review', Object.assign({ session_id: state.sessions.current, scope: 'git' }, extra || {}));
    if (!r || !r.ok) throw new Error((r && r.error) || '生成失败');
    const m = ideReviewAiMarkdown(r);
    RC.summary.status = 'done'; RC.summary.meta = m.meta;
    ideReviewAiDraw(box, m.html, m.meta, 'work-preview-md');
    rcHeader();
  } catch (e) {
    RC.summary.status = 'error'; RC.summary.error = (e && e.message) || String(e);
    ideReviewAiDraw(box, '<div class="ide-review-ai-err">' + rcEsc(RC.summary.error)
      + '</div><button type="button" class="review-btn" data-rc-action="summary-retry">重试</button>', '', '');
  }
}
function rcOpenReadOnly(doc, opts) {
  const o = opts || {};
  RC.mode = 'git'; RC.summary = null;
  RC.git = { path: o.path || '', title: o.title || 'Git 改动', stat: o.stat || '', scheme: o.scheme || 'gitdiff' };
  RC.hunkIdx = 0;
  rcState(null);
  rcRenderDiffTools(null);
  rcOpenSurface('ide');
  rcHeader();
  void rcSummaryClear();
  void rcShowDoc(doc, o.path || o.title || '', {
    scheme: RC.git.scheme, query: 'git-' + Date.now() + '-' + (++ideReviewSeq), lineNumbers: false, lang: o.lang,
  }).catch(() => {});
  rcRenderHunkBar(null, doc, true);
  if (o.path) void rcLoadAnnos(o.path); else { RC.annos = []; RC.annosPath = ''; rcRenderAnnos(); rcHeader(); }
}
/* Phase 4：Git 只读 diff 走 DiffDocument（Monaco DiffEditor / hunks / summary / binary 降级），旧响应仍回退合成文档。 */
async function rcOpenReadOnlyDocument(doc, opts) {
  const o = opts || {};
  RC.mode = 'git'; RC.summary = null;
  RC.git = { path: o.path || '', title: o.title || 'Git 改动', stat: o.stat || '', scheme: o.scheme || 'gitdiff' };
  RC.hunkIdx = 0;
  rcState(null);
  rcRenderDiffTools(null);
  rcOpenSurface('ide');
  rcHeader();
  void rcSummaryClear();
  try {
    await rcShowDiffDocument(doc, o.path || o.title || '', {
      scheme: RC.git.scheme, query: 'git-' + Date.now() + '-' + (++ideReviewSeq),
      lineNumbers: true, lang: o.lang,
    });
  } catch (e) {
    rcState('error', (e && e.message) || '无法显示 diff', [{ id: 'rc-dismiss', label: '关闭提示' }]);
    return;
  }
  rcRenderHunkBar(null, RC.doc, true);
  if (o.path) void rcLoadAnnos(o.path); else { RC.annos = []; RC.annosPath = ''; rcRenderAnnos(); rcHeader(); }
}
async function rcOpenReadOnlyPatch(title, patchOrFiles, statText) {
  const structured = Array.isArray(patchOrFiles) || (patchOrFiles && typeof patchOrFiles === 'object');
  if (structured && window.GMIDE && GMIDE.patchViewer) {
    RC.mode = 'git'; RC.summary = null;
    RC.git = { path: '', title: title || '提交', stat: statText || '', scheme: 'gitcommit' };
    RC.hunkIdx = 0;
    rcState(null);
    rcDisposeModel();
    rcRenderDiffTools(null);
    rcRenderHunkBar(null, null, true);
    rcOpenSurface('ide');
    rcHeader();
    void rcSummaryClear();
    const M = state.ideMonaco || (typeof loadMonaco === 'function' ? await loadMonaco() : null);
    const host = rcEl('ide-diff-editor');
    if (!M || !host) {
      rcState('error', '编辑器未加载，无法显示提交 patch', [{ id: 'rc-dismiss', label: '关闭提示' }]);
      return;
    }
    if (RC.editor) rcDestroyLegacyEditor();
    try { host.replaceChildren(); } catch (e) { /* 忽略 */ }
    const files = Array.isArray(patchOrFiles) ? patchOrFiles : (patchOrFiles.files || []);
    const handle = GMIDE.patchViewer.open(M, host, { files: files }, {
      theme: typeof ideMonacoThemeName === 'function' ? ideMonacoThemeName() : 'vs',
      lineNumbers: true,
    });
    RC.patchView = handle;
    RC.renderMode = 'patch';
    RC.doc = { rows: [], text: '', hunkAt: [], patch: true };
    RC.annos = []; RC.annosPath = ''; rcRenderAnnos(); rcHeader();
    return;
  }
  rcOpenReadOnly(GMIDE.diff.makePatchDoc(typeof patchOrFiles === 'string' ? patchOrFiles : ''), {
    title: title || '提交', stat: statText || '', scheme: 'gitcommit',
  });
}
async function ideGitOpenDiff(rel, staged) {
  let r;
  try {
    r = await api('/api/git/diff', { session_id: state.sessions.current, path: rel, staged: !!staged });
  } catch (e) {
    return typeof toast === 'function' && toast('读取改动失败：' + ((e && e.message) || e));
  }
  if (!r || !r.ok) return typeof toast === 'function' && toast((r && r.error) || '读取改动失败');
  const title = staged ? 'Git 改动（已暂存）' : 'Git 改动';
  if (r.document && rcFlag('diffViewerV2')) {
    const st = r.document.stats || {};
    await rcOpenReadOnlyDocument(r.document, {
      path: rel, title: title, stat: '+' + (Number(st.adds) || 0) + '  −' + (Number(st.dels) || 0),
    });
    return;
  }
  if (r.binary) return typeof toast === 'function' && toast('二进制文件不支持文本对比');
  rcOpenReadOnly(GMIDE.diff.makeDoc(r), {
    path: rel, title: title, stat: '+' + (r.adds || 0) + '  −' + (r.dels || 0),
  });
}
function ideGitOpenPatch(title, patchOrFiles, statText) {
  return rcOpenReadOnlyPatch(title, patchOrFiles, statText);
}

/* ---------------- 交互绑定 / 动作委托 ---------------- */
function rcOnAction(el) {
  const act = el.dataset.rcAction;
  const it = rcActiveItem();
  if (act === 'summary-fold') rcSummaryFold();
  else if (act === 'summary-close') rcSummaryClear();
  else if (act === 'summary-retry') {
    if (RC.mode === 'git-review' && RC.summary) void ideGitReview(RC.summary.extra, RC.summary.title);
    else if (RC.summaryRetry) RC.summaryRetry();
    else void ideReviewAiSummary();
  } else if (act === 'rc-retry') { if (RC.retry) void RC.retry(); }
  else if (act === 'rc-open-file') { const p = rcCurrentPath(); if (p) { ideReviewClose(); if (typeof openIdeFile === 'function') { if (state.uiMode === 'ide') openIdeFile(p); else if (typeof setUiMode === 'function') setUiMode('ide').then(() => openIdeFile(p)); } } }
  else if (act === 'rc-dismiss') rcState(null);
  else if (act === 'rc-keep-expired') { if (it && (it.expired || it.noEffect)) void ideReviewSettle('accept'); }
  else if (act === 'hunk-prev') rcStepHunk(-1);
  else if (act === 'hunk-next') rcStepHunk(1);
  else if (act === 'diff-side') {
    const st = rcStore();
    const prefs = rcViewPrefs();
    const next = prefs.side === 'auto' ? 'split' : (prefs.side === 'split' ? 'unified' : 'auto');
    if (st && typeof st.setPrefs === 'function') st.setPrefs({ side: next });
    else RC.side = next;
    if (RC.diffView && typeof RC.diffView.updateOptions === 'function') RC.diffView.updateOptions({ side: next });
    rcRenderDiffTools(it);
  } else if (act === 'diff-ws') {
    const st = rcStore();
    const prefs = rcViewPrefs();
    const next = !prefs.ignoreWhitespace;
    if (st && typeof st.setPrefs === 'function') st.setPrefs({ ignoreWhitespace: next });
    if (RC.diffView && typeof RC.diffView.updateOptions === 'function') RC.diffView.updateOptions({ ignoreWhitespace: next, side: prefs.side });
    if (RC.lastPath && it && it.path === RC.lastPath) void rcRenderAI({ preserveScroll: true });
    else rcRenderDiffTools(it);
  } else if (act === 'diff-expand') {
    RC.expand = Math.min(500, (Number(RC.expand) || 0) + 10);
    void rcRenderAI({ preserveScroll: true, keepHunk: true });
  } else if (act === 'hunk-jump') {
    const ln = Number(el.dataset.line) || 0;
    const chip = el.closest('.hunk-chip');
    if (chip && chip.dataset.hi != null) RC.hunkIdx = Number(chip.dataset.hi);
    if (ln) rcRevealLine(ln);
    rcMarkHunkActive();
  } else if (act === 'hunk-keep') {
    if (it && !ideReviewBusy) {
      const hi = Number(el.dataset.hi);
      const done = () => {
        const chip = el.closest('.hunk-chip'); if (chip) chip.remove();
        const bar = rcEl('ide-hunk-bar');
        if (bar && !bar.querySelector('.hunk-chip')) bar.classList.add('hidden');
        rcRenderDiffTools(it);
      };
      const st = rcStore();
      if (st && typeof st.acceptHunk === 'function') {
        void st.acceptHunk(it, hi, { context: rcEffectiveCtx() }).then((res) => {
          if (!res || !res.ok) {
            rcState('error', '接受这一段失败：' + ((res && res.error) || '未知错误'), [
              { id: 'rc-retry', label: '重试', primary: true }, { id: 'rc-open-file', label: '查看文件' }, { id: 'rc-dismiss', label: '关闭提示' },
            ]);
            return;
          }
          done();
        }).catch((e) => {
          rcState('error', '接受这一段失败：' + ((e && e.message) || e), [
            { id: 'rc-retry', label: '重试', primary: true }, { id: 'rc-open-file', label: '查看文件' }, { id: 'rc-dismiss', label: '关闭提示' },
          ]);
        });
      } else {
        it.kept = it.kept || {}; it.kept[hi] = true;
        done();
      }
    }
  } else if (act === 'hunk-undo') {
    if (it && !ideReviewBusy) void rcRevertHunk(it, Number(el.dataset.hi));
  } else if (act === 'annos-close') { RC.annosOpen = false; rcRenderAnnos(); rcHeader(); }
  else if (act === 'anno-jump') rcJumpAnno(Number(el.dataset.line) || 1);
}
function ideReviewKeydown(e) {
  if (!RC.open) return;
  const c = rcCenter();
  if (!c) return;
  const root = RC.surface === 'modal' ? rcEl('review-modal') : c;
  if (!root || root.classList.contains('hidden')) return;
  const a = document.activeElement;
  if (a && a !== document.body && !c.contains(a) && !(root && root.contains(a)) && !(a.closest && a.closest('.review-bar'))) return;
  if (e.key === 'Escape') {
    const rb = rcBarEl();
    if (rb && rb.classList.contains('more-open')) { e.preventDefault(); rcCloseMore(); return; }
  }
  if (e.key === 'Escape' && RC.surface === 'modal') { e.preventDefault(); ideReviewClose(); return; }
  const hit = (typeof hkHit === 'function') ? hkHit(e, ['ide']) : null;
  if (!hit || hit.id.indexOf('ide.review') !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  if (hit.id === 'ide.reviewAccept') { if (RC.mode === 'ai') void ideReviewSettle('accept'); }
  else if (hit.id === 'ide.reviewReject') { if (RC.mode === 'ai') void ideReviewSettle('undo'); }
  else if (hit.id === 'ide.reviewAcceptAll') { if (RC.mode === 'ai') void ideReviewSettleAll('accept', rcQueueItems()); }
  else if (hit.id === 'ide.reviewRejectAll') { if (RC.mode === 'ai') void ideReviewSettleAll('undo', rcQueueItems()); }
  else if (hit.id === 'ide.reviewPrev') rcStepHunk(-1);
  else if (hit.id === 'ide.reviewNext') rcStepHunk(1);
  else if (hit.id === 'ide.reviewSummary') rcSummaryButton();
}
let rcUiBound = false;
const rcBoundGroups = {};
function ideReviewBindGroup(gid) {
  const id = rcNormGid(gid);
  if (rcBoundGroups[id]) return;
  const prev = rcGid();
  rcSetGroup(id);
  rcBoundGroups[id] = true;
  if (!rcEnsureGroupDom(id) || !rcEl('ide-review-keep')) { rcBoundGroups[id] = false; rcSetGroup(prev); return; }
  const on = (rid, fn) => {
    const b = rcEl(rid);
    if (!b) return;
    b.onclick = () => {
      if (typeof ideSetActiveGroup === 'function' && typeof state !== 'undefined' && state.ideActiveGroup !== id) ideSetActiveGroup(id);
      else rcSetGroup(id);
      if (rid !== 'ide-review-more-btn') rcCloseMore();
      fn();
    };
  };
  on('ide-review-prev', () => ideReviewStep(-1));
  on('ide-review-next', () => ideReviewStep(1));
  on('ide-review-undo', () => { void ideReviewSettle('undo'); });
  on('ide-review-keep', () => { void ideReviewSettle('accept'); });
  on('ide-review-accept-all', () => { void ideReviewSettleAll('accept', rcQueueItems()); });
  on('ide-review-reject-all', () => { void ideReviewSettleAll('undo', rcQueueItems()); });
  on('ide-review-ai-btn', () => rcSummaryButton());
  on('ide-review-open-ide', () => ideReviewOpenInIde());
  on('ide-review-annos-btn', () => { RC.annosOpen = !RC.annosOpen; rcRenderAnnos(); rcHeader(); });
  on('ide-review-close', () => ideReviewClose());
  on('ide-review-more-btn', () => {
    const bar = rcBarEl();
    if (!bar) return;
    const show = !bar.classList.contains('more-open');
    bar.classList.toggle('more-open', show);
    const b = rcEl('ide-review-more-btn');
    if (b) b.setAttribute('aria-expanded', show ? 'true' : 'false');
  });
  const c = rcCenter();
  if (c) {
    c.addEventListener('click', (e) => {
      if (typeof ideSetActiveGroup === 'function' && typeof state !== 'undefined' && state.ideActiveGroup !== id) ideSetActiveGroup(id);
      else rcSetGroup(id);
      const el = e.target && e.target.closest ? e.target.closest('[data-rc-action]') : null;
      if (el) { e.preventDefault(); rcOnAction(el); }
    });
  }
  const host = rcEl('ide-diff');
  if (host) host.addEventListener('mousedown', () => {
    if (typeof ideSetActiveGroup === 'function' && typeof state !== 'undefined' && state.ideActiveGroup !== id) ideSetActiveGroup(id);
    rcSetGroup(id);
  }, true);
  rcSetGroup(prev);
}
function ideReviewBindUI() {
  // IDE 面板惰性挂载：Solo 冷启动时审阅 DOM 还不在页面里，但顶部提示栏 / 全局快捷键在模板外，要先绑定。
  if (document.getElementById('ide-review-keep')) {
    ideReviewBindGroup('left');
    if (typeof ideGroupsInit === 'function') Object.keys(ideGroupsInit()).forEach((gid) => ideReviewBindGroup(gid));
    else ideReviewBindGroup('right');
  }
  if (rcUiBound) return;
  rcUiBound = true;
  document.addEventListener('keydown', ideReviewKeydown);
  ideReviewTipBind();
}

/* ---------------- 聊天流里的文件改动声明（live / 历史共用） ---------------- */
const FC_ICON = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round">'
  + '<path d="M4 1.9h4.6L12.1 5.4v8.7H4z"/><path d="M8.6 1.9v3.5h3.5"/></svg>';
function ideChangedOpen(it) {
  if (!it || !it.path) return;
  if (it.sid && state.sessions.current && it.sid !== state.sessions.current) return typeof toast === 'function' && toast('这个文件属于之前的会话，切回该会话后才能打开');
  if (typeof openReference === 'function') return openReference({ path: it.path });
  if (typeof setUiMode !== 'function' || typeof openIdeFile !== 'function') return typeof toast === 'function' && toast('IDE 还没有准备好');
  setUiMode('ide').then(() => openIdeFile(it.path)).catch((e) => typeof toast === 'function' && toast('打开失败：' + ((e && e.message) || e), 'error'));
}
function ideReviewOpenInIde() {
  const it = rcActiveItem();
  if (!it || !it.path) return;
  if (it.sid && state.sessions.current && it.sid !== state.sessions.current) return typeof toast === 'function' && toast('这个文件属于之前的会话，切回该会话后才能打开');
  ideReviewClose({ restoreFocus: false });
  ideChangedOpen(it);
}
function placeArtifactInEvidence(box, el) {
  if (!box || !el) return;
  let anchor = null;
  box.querySelectorAll(':scope > .review-card').forEach((r) => { anchor = r.nextSibling; });
  if (anchor) box.insertBefore(el, anchor); else box.insertBefore(el, box.firstChild);
}
function ideChangedAttachEl(rowOrWrap, el) {
  if (!rowOrWrap || !el) return;
  const wrap = rowOrWrap._wrap || rowOrWrap;
  const box = (typeof ensureRunEvidence === 'function') ? ensureRunEvidence(rowOrWrap) : null;
  if (box) {
    placeArtifactInEvidence(box, el);
    if (typeof placeRunEvidence === 'function') placeRunEvidence(rowOrWrap);
    return;
  }
  if (!wrap || !wrap.children) return;
  let anchor = null;
  for (let i = 0; i < wrap.children.length; i++) {
    const n = wrap.children[i];
    if (n.classList.contains('msg-actions') || n.classList.contains('live-bar') || n.classList.contains('end-note') || n.classList.contains('typing')) { anchor = n; break; }
  }
  if (anchor) wrap.insertBefore(el, anchor); else wrap.appendChild(el);
}
function ideChangedPlace(c) { if (c) ideChangedAttachEl(c.row, c.el); }
function ideChangedRowEl(g) {
  const row = document.createElement('div');
  row.className = 'fc-row';
  const file = document.createElement('button');
  file.type = 'button'; file.className = 'fc-file'; file.title = g.path;
  file.innerHTML = '<span class="fc-ico">' + FC_ICON + '</span><span class="fc-name"></span><span class="fc-path"></span><span class="fc-file-stat"><b class="add"></b> <b class="del"></b></span>';
  file.querySelector('.fc-name').textContent = rcBase(g.path);
  file.querySelector('.fc-path').textContent = '.\\' + String(g.path).replace(/\//g, '\\');
  file.querySelector('.fc-file-stat .add').textContent = '+' + g.adds;
  file.querySelector('.fc-file-stat .del').textContent = '−' + g.dels;
  file.onclick = () => ideChangedOpen(g);
  row.appendChild(file);
  const tokens = Array.isArray(g.tokens) ? g.tokens.filter(Boolean) : [];
  if (!tokens.length) return row;
  const settled = state.ideSettledTokens || {};
  const pending = tokens.filter((t) => !settled[t]);
  const acts = document.createElement('span');
  acts.className = 'fc-acts';
  const view = document.createElement('button');
  view.type = 'button'; view.className = 'fc-act'; view.dataset.role = 'view';
  view.textContent = pending.length ? '查看变更' : '已处理';
  view.title = pending.length ? '查看这次改动的差异' : '这次改动已经处理过了';
  view.disabled = !pending.length;
  view.onclick = (e) => { e.stopPropagation(); if (pending.length) reviewOpenFor(g.path, pending[0]); };
  const undo = document.createElement('button');
  undo.type = 'button'; undo.className = 'fc-act'; undo.dataset.role = 'undo';
  undo.textContent = !pending.length ? (tokens.every((t) => settled[t] === 'accepted') ? '已保留' : '已撤回') : '撤回';
  undo.title = '撤回这次改动';
  undo.disabled = !pending.length;
  undo.onclick = async (e) => {
    e.stopPropagation();
    if (!pending.length || undo.disabled) return;
    undo.disabled = true;
    try {
      const r = await api('/api/agent/undo', { session_id: g.sid || state.sessions.current, tokens: pending });
      if (!r || !r.ok) {
        undo.disabled = false;
        return typeof toast === 'function' && toast((r && r.error) || '撤回失败：快照可能已过期');
      }
      state.ideSettledTokens = state.ideSettledTokens || {};
      pending.forEach((t) => { state.ideSettledTokens[t] = 'undone'; if (typeof reviewForgetToken === 'function') reviewForgetToken(t); });
      await rcReloadPaths([g.path]);
      ideReviewSyncCards(pending, '已撤回');
      if (state.ideDiffs) delete state.ideDiffs[g.path];
      ideReviewCardRefresh(); ideReviewTipRefresh();
      undo.textContent = '已撤回'; undo.disabled = true; view.disabled = true; view.textContent = '已处理';
      if (typeof toast === 'function') toast('已撤回该文件的改动');
    } catch (err) {
      undo.disabled = false;
      if (typeof toast === 'function') toast('撤回失败：' + ((err && err.message) || err));
    }
  };
  acts.append(view, undo);
  row.appendChild(acts);
  return row;
}
function ideChangedGroupsFromTools(tools) {
  const groups = [];
  (tools || []).forEach((t) => {
    if (!t || !t.write || !t.undo) return;
    const name = String(t.tool || '');
    if (!/^(write_file|edit_file|multi_edit|apply_patch|apply_worktree|delete_file|move_file|copy_file|make_dir|notebook_edit|recover_file|download_file|doc_create)$/.test(name)) return;
    const a = t.args || {};
    const path = String(a.path || a.to || a.from || '').replace(/\\/g, '/');
    if (!path) return;
    const c = ideReviewCounts(name, a);
    let g = groups.find((x) => x.path === path);
    if (!g) { g = { path: path, sid: t.sid || state.sessions.current || '', adds: 0, dels: 0, tokens: [] }; groups.push(g); }
    if (t.undo && g.tokens.indexOf(t.undo) < 0) g.tokens.push(t.undo);
    g.adds += c.adds; g.dels += c.dels;
  });
  return groups;
}
function ideFilesChangedCard(groups, opts) {
  const o = opts || {};
  const open = o.open !== false;
  const status = o.status || '';
  const el = o.el || document.createElement('div');
  el._open = open;
  if (o.beforeRender) o.beforeRender(el);
  el.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'fc-head';
  head.setAttribute('role', 'button');
  head.setAttribute('aria-expanded', open ? 'true' : 'false');
  head.tabIndex = 0;
  head.innerHTML = '<span class="fc-ico fc-ico-head">' + FC_ICON + '</span><span class="fc-title"></span><span class="fc-caret">' + (open ? '⌃' : '⌄')
    + '</span><span class="fc-status"></span><span class="fc-stat"><b class="add"></b> <b class="del"></b></span>'
    + '<button type="button" class="fc-open" title="在 IDE 中打开">↗</button>';
  head.querySelector('.fc-title').textContent = groups.length + ' 个文件已更改';
  const st = head.querySelector('.fc-status');
  st.textContent = status; st.classList.toggle('undone', status === '已撤销');
  const adds = groups.reduce((n, g) => n + (Number(g.adds) || 0), 0);
  const dels = groups.reduce((n, g) => n + (Number(g.dels) || 0), 0);
  head.querySelector('.fc-stat .add').textContent = '+' + adds;
  head.querySelector('.fc-stat .del').textContent = '−' + dels;
  head.querySelector('.fc-open').onclick = (e) => { e.stopPropagation(); ideChangedOpen(groups[0]); };
  const list = document.createElement('div');
  list.className = 'fc-list';
  groups.forEach((g) => list.appendChild(ideChangedRowEl(g)));
  el.append(head, list);
  const setOpen = (next) => {
    el._open = next;
    if (o.onOpen) o.onOpen(next);
    const caretEl = head.querySelector('.fc-caret');
    if (caretEl) caretEl.textContent = next ? '⌃' : '⌄';
    head.setAttribute('aria-expanded', next ? 'true' : 'false');
    if (typeof foldTransition === 'function') foldTransition(el, list, next, { cls: 'collapsed' });
    else el.classList.toggle('collapsed', !next);
  };
  head.onclick = () => setOpen(!(typeof foldIsOpen === 'function' ? foldIsOpen(el, 'collapsed') : !el._open));
  head.onkeydown = (e) => {
    if (e.target !== head) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    setOpen(!(typeof foldIsOpen === 'function' ? foldIsOpen(el, 'collapsed') : !el._open));
  };
  el.classList.toggle('collapsed', !open);
  return { el: el, head: head, list: list, setOpen: setOpen };
}
function ideChangedHistoryCard(tools) {
  const groups = ideChangedGroupsFromTools(tools);
  if (!groups.length) return null;
  return ideFilesChangedCard(groups, { open: false }).el;
}
function ideChangedHistoryAttach(wrap, tools) {
  if (!wrap || !wrap.querySelector) return;
  if (wrap.querySelector('.files-changed')) return;
  const el = ideChangedHistoryCard(tools);
  if (!el) return;
  ideChangedAttachEl(wrap, el);
}
function ideReviewCounts(name, args) {
  const lines = (s) => String(s == null ? '' : s).replace(/\r\n/g, '\n').split('\n').length;
  if (!args) return { adds: 0, dels: 0 };
  if (name === 'edit_file') return { adds: lines(args.new), dels: lines(args.old) };
  if (name === 'write_file') return { adds: lines(args.content), dels: 0 };
  if (name === 'apply_worktree') return { adds: Number(args.adds) || 0, dels: Number(args.dels) || 0 };
  if (name === 'multi_edit') {
    const edits = Array.isArray(args.edits) ? args.edits : [];
    return edits.reduce((acc, e) => ({ adds: acc.adds + lines(e && e.new), dels: acc.dels + lines(e && e.old) }), { adds: 0, dels: 0 });
  }
  return { adds: 0, dels: 0 };
}
function ideReviewItemStatus(it) { return rcItemStatus(it); }
function ideReviewItemOf(token) {
  const all = (state.ideReview || []).concat(state.ideReviewPending || []);
  return all.find((it) => (it.tokens || []).indexOf(token) >= 0) || null;
}
/** P5：从工作区快照恢复审阅队列（不主动打开审阅面板；token 过期时由审阅中心提示）。 */
function ideReviewRestoreSnapshot() {
  const st = rcStore();
  if (st && typeof st.restore === 'function') {
    const ok = st.restore();
    if (!ok) return false;
    if (typeof ideUpdateDiffBtn === 'function') ideUpdateDiffBtn();
    if (typeof ideReviewCardRefresh === 'function') ideReviewCardRefresh();
    if (typeof ideReviewTipRefresh === 'function') ideReviewTipRefresh();
    return true;
  }
  if (!window.GMIDE || !GMIDE.workspace) return false;
  const rv = GMIDE.workspace.get().review || {};
  const items = Array.isArray(rv.items) ? rv.items : [];
  const pending = Array.isArray(rv.pending) ? rv.pending : [];
  if (!items.length && !pending.length) return false;
  if ((state.ideReview || []).length || (state.ideReviewPending || []).length) return false;
  const clone = (x) => Object.assign({}, x, { tokens: (x.tokens || []).slice() });
  state.ideReview = items.map(clone);
  state.ideReviewPending = pending.map(clone);
  state.ideSettledTokens = Object.assign({}, rv.settled || {});
  if (typeof ideUpdateDiffBtn === 'function') ideUpdateDiffBtn();
  if (typeof ideReviewCardRefresh === 'function') ideReviewCardRefresh();
  if (typeof ideReviewTipRefresh === 'function') ideReviewTipRefresh();
  return true;
}
function ideUpdateDiffBtn() {
  const b = rcEl('ide-diff-btn');
  const has = (state.ideReview || []).length || (state.ideReviewPending || []).length;
  if (b) b.classList.toggle('hidden', !has);
  if (typeof renderIdeTabs === 'function') renderIdeTabs();
}
function ideReviewSyncCards(tokens, label) {
  (tokens || []).forEach((t) => {
    try {
      document.querySelectorAll('[data-review-token]').forEach((b) => {
        if (b.getAttribute('data-review-token') !== t) return;
        b.disabled = true;
        b.textContent = b.dataset && b.dataset.role === 'view' ? '已处理' : label;
      });
    } catch (e) { /* 忽略 */ }
  });
}
function ideReviewAdd(rel, token, name, args, row, sid) {
  if (!rel || !token) return;
  rel = String(rel).replace(/\\/g, '/');
  const owner = sid || state.sessions.current;
  if (!state.ideReviewPending) state.ideReviewPending = [];
  const pending = state.ideReviewPending;
  if (!pending.some((x) => (x.sid || owner) === owner)) RC.tipClosed = false;
  let it = pending.find((x) => x.path === rel && (x.sid || owner) === owner);
  if (!it) {
    it = { path: rel, tokens: [], baseToken: token, name: name || 'edit_file', sid: owner, adds: 0, dels: 0 };
    pending.push(it);
  }
  if (it.tokens.indexOf(token) < 0) it.tokens.push(token);
  const c = ideReviewCounts(name, args);
  it.adds += c.adds; it.dels += c.dels;
  if (!state.ideDiffs) state.ideDiffs = {};
  state.ideDiffs[rel] = it.baseToken;
  if ((state.ideReview || []).indexOf(it) < 0) state.ideReview.push(it);
  rcStoreTouch('add');
  ideUpdateDiffBtn();
  ideReviewLiveCard(row, owner);
}
function ideReviewLiveCard(row, sid) {
  if (!row || !row._wrap || !row._wrap.isConnected) return;
  const owner = sid || state.sessions.current;
  const items = (state.ideReviewPending || []).filter((it) => (it.sid || owner) === owner);
  if (!items.length) return;
  let c = (state.changeCards || []).find((x) => x.row === row);
  if (!c) {
    const stale = row._wrap.querySelector('.files-changed');
    if (stale) stale.remove();
    c = { row: row, items: [], el: null, open: true, sid: owner };
    state.changeCards.push(c);
  }
  items.forEach((it) => { if ((c.items || []).indexOf(it) < 0) c.items.push(it); });
  ideReviewCardRefresh();
  RC.tipLive = true;
  ideReviewTipShow();
}
function ideReviewEndTurn(row, quiet, sid) {
  const owner = sid || state.sessions.current;
  const all = state.ideReviewPending || [];
  const pending = all.filter((it) => (it.sid || owner) === owner);
  state.ideReviewPending = all.filter((it) => (it.sid || owner) !== owner);
  if (!pending.length) return;
  const fresh = pending.filter((it) => (state.ideReview || []).indexOf(it) < 0);
  const queued = pending.filter((it) => (state.ideReview || []).indexOf(it) >= 0);
  const start = queued.length ? state.ideReview.indexOf(queued[0]) : state.ideReview.length - fresh.length;
  fresh.forEach((it) => state.ideReview.push(it));
  rcStoreTouch('end-turn');
  ideUpdateDiffBtn();
  if (row) ideReviewCardBuild(row, pending, owner);
  ideReviewCardRefresh();
  if (!state.ideReview.length) return;
  const isCurSid = owner === state.sessions.current;
  if (isCurSid) {
    if (!quiet) RC.tipLive = false;
    RC.tipClosed = false;
    ideReviewTipShow();
  }
  rcSummaryClear();
  rcState(null);
  ideReviewPrefetchStats(pending);
  if (!quiet && isCurSid && (state.uiMode === 'ide' || state.uiMode === 'solo')) ideReviewShow(start);
}
const RC_PREFETCH = new Set();
function rcAbortPrefetch() {
  RC_PREFETCH.forEach((ctrl) => { try { ctrl.abort(); } catch (e) { /* 忽略 */ } });
  RC_PREFETCH.clear();
}
async function ideReviewPrefetchStats(items) {
  const active = (state.ideReview || [])[state.ideReviewIdx];
  const activeTokens = active && Array.isArray(active.tokens) ? active.tokens : [];
  const tPref = diffPerfNow();
  await Promise.all((items || []).map(async (it) => {
    if (!it || !it.baseToken) return;
    if (state.ideSettledTokens && state.ideSettledTokens[it.baseToken]) return;
    if (active && (it === active || activeTokens.indexOf(it.baseToken) >= 0)) return;
    const ctrl = new AbortController();
    RC_PREFETCH.add(ctrl);
    try {
      const r = await api('/api/sandbox/diff', {
        session_id: it.sid || state.sessions.current, undo: it.baseToken, path: it.path, stat: 1,
      }, { signal: ctrl.signal });
      if (!r || !r.ok) return;
      it.adds = Number(r.adds) || 0; it.dels = Number(r.dels) || 0;
    } catch (e) { /* 统计失败 / 取消不影响审阅 */ }
    finally { RC_PREFETCH.delete(ctrl); }
  }));
  diffPerfMark('diff.prefetch', { files: (items || []).length, ms: +(diffPerfNow() - tPref).toFixed(1) });
  if (typeof renderIdeTabs === 'function') renderIdeTabs();
  ideReviewCardRefresh(); ideReviewTipRefresh();
}
function ideReviewCardBuild(row, items, sid) {
  if (!row || !items || !items.length) return;
  const ex = (state.changeCards || []).find((c) => c.row === row);
  if (ex) {
    items.forEach((it) => { if ((ex.items || []).indexOf(it) < 0) ex.items.push(it); });
    return;
  }
  const stale = row._wrap && row._wrap.querySelector && row._wrap.querySelector('.files-changed');
  if (stale) stale.remove();
  state.changeCards.push({ row: row, items: items.slice(), el: null, open: true, sid: sid || state.sessions.current });
}
function ideReviewCardRefresh() {
  const alive = [];
  (state.changeCards || []).forEach((c) => {
    if (!c.row || !c.row._wrap) return;
    const items = (c.items || []).filter((it) => it && it.path);
    if (!items.length) { if (c.el && c.el.parentNode) c.el.remove(); return; }
    if (!c.row._wrap.isConnected) {
      if (c.sid && state.streams && state.streams[c.sid]) { alive.push(c); return; }
      if (c.el && c.el.parentNode) c.el.remove();
      return;
    }
    alive.push(c);
    if (!c.el) { c.el = document.createElement('div'); c.el.className = 'files-changed'; c.el._open = c.open !== false; }
    const groups = [];
    items.forEach((it) => {
      let g = groups.find((x) => x.path === it.path);
      if (!g) { g = { path: it.path, sid: it.sid, adds: 0, dels: 0, states: [], tokens: [] }; groups.push(g); }
      g.adds += Number(it.adds) || 0; g.dels += Number(it.dels) || 0;
      (it.tokens || []).forEach((t) => { if (t && g.tokens.indexOf(t) < 0) g.tokens.push(t); });
      g.states.push(rcItemStatus(it));
    });
    const states = groups.reduce((a, g) => a.concat(g.states), []);
    const done = states.every((s) => s !== 'pending');
    const status = !done ? '' : states.every((s) => s === 'accepted') ? '已保留' : states.every((s) => s === 'undone') ? '已撤销' : '已处理';
    ideFilesChangedCard(groups, {
      el: c.el, open: c.el._open !== false, status: status,
      beforeRender: (el) => { if (el._foldAnim) { try { el._foldAnim.cancel(); } catch (e) { /* 忽略 */ } el._foldAnim = null; } },
      onOpen: (next) => { c.open = next; },
    });
    ideChangedPlace(c);
  });
  state.changeCards = alive;
}

/* ---------------- 输入框上方的审阅提示栏 ---------------- */
const IDE_PLAN_MARK = { done: '✓', doing: '●', pending: '○', blocked: '!' };
function ideReviewTipItems() {
  const cur = state.sessions.current;
  const out = [];
  (state.ideReview || []).concat(state.ideReviewPending || []).forEach((it) => {
    if (out.indexOf(it) >= 0) return;
    if (it.sid && cur && it.sid !== cur) return;
    if (rcItemStatus(it) === 'pending') out.push(it);
  });
  return out;
}
function ideReviewTipShow() {
  if (RC.tipClosed) return;
  if (!ideReviewTipItems().length) return ideReviewTipHide();
  RC.tipSid = state.sessions.current;
  ideReviewTipRefresh();
}
function ideReviewTipHide() {
  const bar = rcEl('review-tip');
  if (bar) bar.classList.add('hidden');
  ideReviewTipFill('');
  if (typeof window.uiInspectorRefreshChanges === 'function') window.uiInspectorRefreshChanges();
}
function ideReviewTipRefresh() {
  if (typeof window.uiInspectorRefreshChanges === 'function') window.uiInspectorRefreshChanges();
  const bar = rcEl('review-tip');
  if (!bar) return;
  if (RC.tipSid && RC.tipSid !== state.sessions.current) return ideReviewTipHide();
  const items = ideReviewTipItems();
  if (!items.length) return ideReviewTipHide();
  bar.classList.remove('hidden');
  const lab = bar.querySelector('.rt-label');
  if (lab) lab.textContent = RC.tipLive ? '文件已修改，需要审查' : '任务已完成，文件需要审查';
  const n = rcEl('rt-files-n');
  if (n) n.textContent = String(items.length);
  if (RC.tipPanel) ideReviewTipFill(RC.tipPanel);
}
function ideReviewTipPanel(which) { ideReviewTipFill(RC.tipPanel === which ? '' : which); }
function ideReviewTipFill(which) {
  const box = rcEl('rt-panel');
  if (!box) return;
  RC.tipPanel = which || '';
  box.innerHTML = '';
  if (!which) { box.classList.add('hidden'); return; }
  if (which === 'tasks') {
    const steps = state.lastPlan || [];
    if (!steps.length) box.innerHTML = '<div class="rt-empty">本轮没有执行计划</div>';
    else {
      const cap = document.createElement('div');
      cap.className = 'rt-cap';
      const done = steps.filter((s) => s.status === 'done').length;
      cap.textContent = '任务项 ' + done + ' / ' + steps.length;
      box.appendChild(cap);
      steps.forEach((s) => {
        const row = document.createElement('div');
        row.className = 'rt-step ' + (s.status || 'pending');
        row.innerHTML = '<span class="rt-mark">' + (IDE_PLAN_MARK[s.status] || IDE_PLAN_MARK.pending) + '</span><span class="rt-step-text"></span>';
        row.querySelector('.rt-step-text').textContent = s.text || '';
        box.appendChild(row);
      });
    }
  } else {
    const items = ideReviewTipItems();
    if (!items.length) box.innerHTML = '<div class="rt-empty">没有待审查的文件</div>';
    else {
      items.forEach((it) => {
        const row = document.createElement('button');
        row.type = 'button'; row.className = 'rt-file'; row.title = it.path || '';
        row.innerHTML = '<span class="rt-file-ico">▤</span><span class="rt-file-name"></span><span class="rt-file-stat"></span>';
        row.querySelector('.rt-file-name').textContent = (it.path || '').split('/').pop();
        row.querySelector('.rt-file-stat').innerHTML = '<b class="add">+' + (it.adds || 0) + '</b> <b class="del">−' + (it.dels || 0) + '</b>';
        row.onclick = () => { ideReviewTipFill(''); reviewOpenFor(it.path, it.baseToken); };
        box.appendChild(row);
      });
    }
  }
  box.classList.remove('hidden');
}
function ideReviewTipBind() {
  const bar = rcEl('review-tip');
  if (!bar) return;
  const on = (sel, fn) => { const el = bar.querySelector(sel); if (el) el.onclick = fn; };
  on('#rt-tasks', () => ideReviewTipPanel('tasks'));
  on('#rt-files', () => ideReviewTipPanel('files'));
  on('#rt-close', () => { RC.tipClosed = true; ideReviewTipHide(); });
  on('#rt-keep', () => { const items = ideReviewTipItems(); if (items.length) void ideReviewSettleAll('accept', items); });
  on('#rt-undo', () => { const items = ideReviewTipItems(); if (items.length) void ideReviewSettleAll('undo', items); });
  document.addEventListener('mousedown', (e) => {
    const rb = rcBarEl();
    if (rb && rb.classList.contains('more-open')) {
      const path = e.composedPath ? e.composedPath() : [];
      const extra = rcEl('ide-review-extra'), mb = rcEl('ide-review-more-btn');
      if ((!extra || path.indexOf(extra) < 0) && (!mb || path.indexOf(mb) < 0)) rcCloseMore();
    }
    if (!RC.tipPanel) return;
    const path = e.composedPath ? e.composedPath() : [];
    if (path.indexOf(bar) >= 0) return;
    ideReviewTipFill('');
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && RC.tipPanel) ideReviewTipFill(''); });
}

/* ---------------- 队列入口：show / open / forget ---------------- */
function reviewForgetToken(token) {
  const list = state.ideReview || [];
  const active = list[state.ideReviewIdx];
  const wasActive = !!(active && (active.tokens || []).indexOf(token) >= 0);
  const st = rcStore();
  if (st && typeof st.forgetToken === 'function') {
    st.forgetToken(token);
  } else {
    const lists = [state.ideReviewPending || [], state.ideReview || []];
    const seen = new Set();
    lists.forEach((arr) => {
      for (let i = arr.length - 1; i >= 0; i--) {
        const it = arr[i];
        if (!it || seen.has(it)) continue;
        seen.add(it);
        const at = (it.tokens || []).indexOf(token);
        if (at < 0) continue;
        it.tokens.splice(at, 1);
        if (it.tokens.length) continue;
        const pi = state.ideReviewPending.indexOf(it); if (pi >= 0) state.ideReviewPending.splice(pi, 1);
        const ii = (state.ideReview || []).indexOf(it); if (ii >= 0) state.ideReview.splice(ii, 1);
      }
    });
    rcStoreTouch('forget-token');
  }
  ideUpdateDiffBtn(); ideReviewCardRefresh(); ideReviewTipRefresh();
  const currentGone = RC.open && wasActive && (!active || !(active.tokens || []).length || !(state.ideReview || []).includes(active));
  if (!currentGone) return;
  if ((state.ideReview || []).length) ideReviewShow(Math.min(state.ideReviewIdx, state.ideReview.length - 1));
  else ideReviewClose();
}
function reviewOpenFor(path, token) {
  if (!token) return;
  if (state.ideSettledTokens && state.ideSettledTokens[token]) return typeof toast === 'function' && toast('这次改动已经处理过了');
  let it = ideReviewItemOf(token);
  if (!it) {
    it = { path: String(path || '').replace(/\\/g, '/'), tokens: [token], baseToken: token, name: 'edit_file', sid: state.sessions.current };
  } else {
    const pi = (state.ideReviewPending || []).indexOf(it);
    if (pi >= 0) state.ideReviewPending.splice(pi, 1);
  }
  if ((state.ideReview || []).indexOf(it) < 0) state.ideReview.push(it);
  rcStoreTouch('open-for');
  ideUpdateDiffBtn();
  return ideReviewShow(state.ideReview.indexOf(it));
}
function ideShowDiff(rel) {
  if (!(state.ideReview || []).length) {
    const token = rel && state.ideDiffs && state.ideDiffs[rel];
    if (!token) return typeof toast === 'function' && toast('没有可对比的改动');
    state.ideReview = [{ path: rel, tokens: [token], baseToken: token, name: 'edit_file', sid: state.sessions.current }];
  }
  let idx = rel ? state.ideReview.findIndex((x) => x.path === rel) : state.ideReviewIdx;
  if (idx < 0) idx = 0;
  return ideReviewShow(idx);
}
function ideReviewShow(idx) {
  const list = state.ideReview || [];
  if (!list.length) return ideReviewClose();
  state.ideReviewIdx = Math.max(0, Math.min(Number(idx) || 0, list.length - 1));
  const surface = ideReviewSurfaceForShow();
  state.ideReviewSurface = surface;
  const prevMode = RC.mode;
  RC.mode = 'ai'; RC.git = null; RC.summary = null; RC.ctx = 3; RC.hunkIdx = 0; RC.expand = 0; RC.lastPath = '';
  if (prevMode !== 'ai') rcSummaryClear();
  rcOpenSurface(surface);
  rcHeader();
  return rcRenderAI();
}

/* ---------------- 公共辅助：状态查询 / Git 入口 / 绑定 ---------------- */
function ideReviewIsOpen() { return RC.open; }
function ideReviewCanAct() { return RC.open && RC.mode === 'ai' && !!rcActiveItem() && !ideReviewBusy; }
function ideReviewMode() { return RC.mode; }
function gitReview(extra, title) { return ideGitReview(extra, title); }
function gitOpenDiff(rel, staged) { return ideGitOpenDiff(rel, staged); }
function ideReviewHostState() {
  return {
    open: RC.open, surface: RC.surface, mode: RC.mode, idx: state.ideReviewIdx,
    items: (state.ideReview || []).length, busy: ideReviewBusy,
    file: rcCurrentPath(), annos: RC.annos.length,
    hunkIdx: RC.hunkIdx, hunkCount: (RC.doc && RC.doc.hunkAt ? RC.doc.hunkAt.length : 0),
    summary: !!RC.aiSummary, annosOpen: RC.annosOpen,
    diffMode: RC.diffView ? 'monaco-diff' : (RC.renderMode || ((RC.doc && RC.doc.diffDocument && RC.doc.diffDocument.render_mode) || 'legacy')),
    diffViewerV2: !!(RC.diffView && rcFlag('diffViewerV2')),
    scrollTop: RC.diffView ? RC.diffView.getScrollTop() : 0,
    expand: Number(RC.expand) || 0,
  };
}
/* Phase 2B：订阅 ReviewStore 统一刷新各展示面（多分组/提示栏/检查器/卡片），避免手工漏同步。 */
(function subscribeReviewStoreRefresh() {
  const st = rcStore();
  if (!st || typeof st.subscribe !== 'function') return;
  let queued = false;
  st.subscribe(function () {
    if (queued) return;
    queued = true;
    const run = function () {
      queued = false;
      try { if (typeof ideUpdateDiffBtn === 'function') ideUpdateDiffBtn(); } catch (e) { /* 忽略 */ }
      try { if (typeof ideReviewCardRefresh === 'function') ideReviewCardRefresh(); } catch (e) { /* 忽略 */ }
      try { if (typeof ideReviewTipRefresh === 'function') ideReviewTipRefresh(); } catch (e) { /* 忽略 */ }
      try { if (typeof rcHeader === 'function') rcHeader(); } catch (e) { /* 忽略 */ }
      try { if (typeof rcRenderDiffTools === 'function') rcRenderDiffTools(rcActiveItem()); } catch (e) { /* 忽略 */ }
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else setTimeout(run, 0);
  });
})();
Object.assign(window.GMIDE = window.GMIDE || {}, {
  review: {
    open: () => RC.open, mode: ideReviewMode, isOpen: ideReviewIsOpen, canAct: ideReviewCanAct,
    show: (i) => ideReviewShow(i), showDiff: (rel) => ideShowDiff(rel),
    openGitDiff: (rel, staged) => ideGitOpenDiff(rel, staged), openGitPatch: ideGitOpenPatch,
    openGitReview: ideGitReview, close: (o) => ideReviewClose(o),
    settle: (a) => ideReviewSettle(a), settleAll: (a, items, o) => ideReviewSettleAll(a, items, o),
    stepHunk: (d) => rcStepHunk(d), summary: () => rcSummaryButton(),
    bind: () => ideReviewBindUI(), getState: ideReviewHostState, aiMarkdown: ideReviewAiMarkdown,
    restoreSnapshot: ideReviewRestoreSnapshot,
  },
});

