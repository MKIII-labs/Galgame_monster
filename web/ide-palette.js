'use strict';
/* ============================================================
   IDE 命令面板 / 快速打开（Ctrl+Shift+P / Ctrl+P / F1）
   ------------------------------------------------------------
   M1：从 ide-core.js 迁出，复用 GMIDE 内核的命令注册表 / store / dom / storage / api。
   对外仍保留 idePaletteOpen / idePaletteClose / idePaletteRender / idePaletteMove / idePaletteRun，
   旧调用方（init.js、面包屑、命令回调）无需改名。
   ============================================================ */
(function () {
  const K = window.GMIDE;
  if (!K) return;
  const store = K.createStore({ open: false, mode: 'file', sel: 0, items: [] });
  const el = K.dom.el;
  const clear = K.dom.clear;

  /* 命令目录：id 省略时用 title 作稳定标识；MRU 仍按 title 存旧键 gm.ide.cmdMru，保证升级后不丢历史。 */
  const PALETTE_COMMANDS = [
    { title: '保存当前文件', key: 'Ctrl+S', run: () => saveIdeFile() },
    { title: '保存全部文件', run: () => ideSaveAll() },
    { title: '快速打开文件', key: 'Ctrl+P', run: () => idePaletteOpen('file') },
    { title: '新建文件', run: () => ideNew(false) },
    { title: '新建文件夹', run: () => ideNew(true) },
    { title: '重命名当前文件', run: () => ideRename() },
    { title: '删除当前文件', run: () => ideDelete() },
    { title: '刷新目录树', run: () => loadIdeTree() },
    { title: '在沙箱内搜索', run: () => ideSwitchSide('search') },
    { title: '添加批注（选中行）', key: 'Ctrl+Alt+M', run: () => ideAnnoAdd() },
    { title: '显示批注面板', run: () => ideSwitchSide('annos') },
    { title: '全仓语义搜索', run: () => {
      ideSwitchSide('search');
      const c = document.querySelector('#ide-search-semantic'); if (c) c.checked = true;
      const i = document.querySelector('#ide-search-input'); if (i) i.focus();
    } },
    { title: '开始 / 继续调试', key: 'F5', run: () => {
      ideSwitchSide('debug');
      if (state.debugActive && state.debugPaused) debugAction('continue');
      else debugStart();
    } },
    { title: '单步跳过', key: 'F10', run: () => debugAction('next') },
    { title: '单步进入', key: 'F11', run: () => debugAction('step_in') },
    { title: '单步跳出', key: 'Shift+F11', run: () => debugAction('step_out') },
    { title: '停止调试', key: 'Shift+F5', run: () => debugStop() },
    { title: '全局替换', run: () => {
      ideSwitchSide('search');
      const i = document.querySelector('#ide-replace-input'); if (i) i.focus();
    } },
    { title: '问题面板', key: 'Ctrl+Shift+M', run: () => ideIntelToggle('problems', true) },
    { title: '文件大纲', key: 'Ctrl+Shift+O', run: () => ideIntelToggle('outline', true) },
    { title: '转到定义', key: 'F12', run: () => ideIntelGoto('definition') },
    { title: '查找引用', key: 'Shift+F12', run: () => ideIntelGoto('references') },
    { title: '重命名符号', key: 'F2', run: () => ideRenameSymbol() },
    { title: 'AI 改写选中代码', key: 'Ctrl+I', run: () => ideInlineEditAI() },
    { title: 'AI 问问选中代码（多轮追问）', key: 'Ctrl+Alt+I', run: () => ideInlineAsk() },
    { title: '网页预览', run: () => idePreviewPreviewHtml() },
    { title: 'Markdown 预览', key: 'Ctrl+Shift+V', run: () => ideMdToggle() },
    { title: 'Markdown 预览到侧边', run: () => ideMdOpenToSide() },
    { title: 'Markdown：修正可自动修的问题', run: () => ideMdFixAll() },
    { title: '导出当前 Markdown 为 PDF', run: () => ideMdExportPdf() },
    { title: '编译 LaTeX（生成 PDF）', key: 'Ctrl+Alt+B', run: () => ideTexBuild() },
    { title: '打开当前 LaTeX 的 PDF', run: () => ideTexOpenPdf() },
    { title: '清理 LaTeX 辅助文件', run: () => ideTexClean() },
    { title: '运行当前文件 / 编译并运行', key: 'Ctrl+Alt+R', run: () => ideRunCurrent() },
    { title: '格式化文档', key: 'Shift+Alt+F', run: () => ideFormatDoc() },
    { title: 'Python：ruff 检查', run: () => ideRuffCheck() },
    { title: 'C：语法检查（gcc）', run: () => ideCCheck(state.ideOpen) },
    { title: '显示资源管理器', run: () => ideSwitchSide('explorer') },
    { title: '收起 / 展开文件管理区', key: 'Ctrl+B', run: () => ideToggleSidebar() },
    { title: '打开 / 关闭底部面板', key: 'Ctrl+J', run: () => {
      if (window.ideBottom && window.ideBottom.toggle) window.ideBottom.toggle();
    } },
    { title: '最大化 / 还原底部面板', run: () => {
      if (window.ideBottom && window.ideBottom.maxToggle) window.ideBottom.maxToggle();
    } },
    { title: '重新打开关闭的编辑器', key: 'Ctrl+Shift+T', run: () => ideReopenClosed() },
    { title: '后退（上一个文件）', key: 'Alt+←', run: () => ideNavGo(-1) },
    { title: '前进（下一个文件）', key: 'Alt+→', run: () => ideNavGo(1) },
    { title: '下一个问题', key: 'F8', run: () => ideProblemJump(1) },
    { title: '上一个问题', key: 'Shift+F8', run: () => ideProblemJump(-1) },
    { title: 'Zen 模式（专注编辑）', key: 'Ctrl+Alt+Z', run: () => ideZenToggle() },
    { title: '拆分编辑器（左右）', key: 'Ctrl+\\', run: () => ideSplitToggle(true) },
    { title: '取消拆分', run: () => ideSplitToggle(false) },
    { title: '在侧边打开当前文件', run: () => ideOpenToSide(state.ideOpen) },
    { title: '显示搜索', key: 'Ctrl+Shift+F', run: () => ideSwitchSide('search') },
    { title: '显示源代码管理', key: 'Ctrl+Shift+G', run: () => ideSwitchSide('git') },
    { title: '显示运行和调试', key: 'Ctrl+Shift+D', run: () => ideSwitchSide('debug') },
    { title: '显示开发工具', key: 'Ctrl+Shift+X', run: () => { ideSwitchSide('tools'); ideToolsRefresh(true); } },
    { title: '折叠 / 展开 AI 对话', key: 'Ctrl+Alt+J', run: () => ideChatToggleFold() },
    { title: '打开 / 关闭终端', key: 'Ctrl+`', run: () => ideTermToggle() },
    { title: '查看 AI 对当前文件的改动', run: () => ideShowDiff(state.ideOpen) },
    { title: 'AI 改动时间线（回到某一步）', run: () => { if (typeof openStepsPanel === 'function') openStepsPanel(); } },
    { title: '在 VS Code 中打开当前沙箱', run: () => ideOpenInVsCode() },
    { title: '从 VS Code 导入设置与扩展清单', run: () => ideImportVsCode() },
    { title: '开发工具状态', run: () => { ideSwitchSide('tools'); ideToolsRefresh(true); } },
    { title: '切换到 Solo 模式', run: () => setUiMode('solo') },
  ];
  K.commands.registerAll(PALETTE_COMMANDS);

  /* 快速打开的文件索引：同一会话同一修订号内复用缓存；目录树变化时作废。 */
  async function fileIndexLoad() {
    const s = curSession();
    const sid = state.sessions.current;
    if (!sid || !s || !s.sandbox) return null;
    const rev = Number(state.ideTreeRev) || 0;
    const c = state.ideFileIndexCache;
    if (c && c.sid === sid && c.rev === rev) return c;
    const p = state.ideFileIndexPending;
    if (p && p.sid === sid && p.rev === rev) return p.promise;
    const promise = K.api('/api/sandbox/files', { session_id: sid }).then((r) => {
      if (state.ideFileIndexPending && state.ideFileIndexPending.promise === promise) state.ideFileIndexPending = null;
      if (!r || !r.ok || state.sessions.current !== sid) return null;
      const list = Array.isArray(r.files) ? r.files.map(String) : [];
      const idx = { sid: sid, rev: rev, list: list, lower: list.map((x) => x.toLowerCase()), set: new Set(list) };
      state.ideFileIndexCache = idx;
      return idx;
    });
    state.ideFileIndexPending = { sid: sid, rev: rev, promise: promise };
    return promise;
  }

  /* 子序列模糊匹配：ideFuzzyScoreLower 假定入参已小写。 */
  function fuzzyScoreLower(t, q) {
    if (!q) return 0;
    let ti = 0;
    let score = 0;
    let streak = 0;
    for (let qi = 0; qi < q.length; qi += 1) {
      const idx = t.indexOf(q[qi], ti);
      if (idx < 0) return -1;
      if (idx === ti) { streak += 1; score += 8 + streak * 4; }
      else { streak = 0; score += Math.max(1, 6 - (idx - ti)); }
      if (idx === 0 || t[idx - 1] === '/' || t[idx - 1] === '_' || t[idx - 1] === '-') score += 6;
      ti = idx + 1;
    }
    const base = t.split('/').pop();
    if (base.indexOf(q) === 0) score += 20;
    else if (base.indexOf(q) >= 0) score += 10;
    return score;
  }
  function fuzzyScore(text, query) {
    return fuzzyScoreLower(String(text || '').toLowerCase(), String(query || '').toLowerCase());
  }

  /* 最近使用：无查询时 MRU 加权；有查询时只做加权，不压过强匹配。 */
  const MRU_KEY = 'gm.ide.cmdMru';
  function mruList() {
    const v = K.storage.readJson(MRU_KEY, []);
    return Array.isArray(v) ? v : [];
  }
  function mruPush(title) {
    if (!title) return;
    const list = mruList().filter((x) => x !== title);
    list.unshift(title);
    K.storage.writeJson(MRU_KEY, list.slice(0, 12));
  }

  function isPaletteOpen() {
    const box = document.querySelector('#ide-cmd');
    return !!box && !box.classList.contains('hidden');
  }
  function bindListEvents(box) {
    if (!box || box.dataset.gmBound === '1') return;
    box.dataset.gmBound = '1';
    box.addEventListener('click', (e) => {
      const row = e.target && e.target.closest ? e.target.closest('.ide-cmd-item') : null;
      if (row) idePaletteRun(Number(row.dataset.i));
    });
  }
  function activeRow(box) {
    return box ? box.querySelector('.ide-cmd-item.active') : null;
  }
  function syncActive(box, inp, sel) {
    if (!box) return;
    box.querySelectorAll('.ide-cmd-item').forEach((node) => {
      const on = Number(node.dataset.i) === sel;
      node.classList.toggle('active', on);
      node.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const act = activeRow(box);
    if (inp) {
      if (act && act.id) inp.setAttribute('aria-activedescendant', act.id);
      else inp.removeAttribute('aria-activedescendant');
    }
    if (act) act.scrollIntoView({ block: 'nearest' });
  }
  function renderRows(box, items, sel) {
    clear(box);
    if (!items.length) {
      box.appendChild(el('div', { class: 'ide-empty', text: '无匹配' }));
      return;
    }
    const frag = document.createDocumentFragment();
    items.forEach((c, i) => {
      frag.appendChild(el('div', {
        class: 'ide-cmd-item' + (i === sel ? ' active' : ''),
        id: 'ide-cmd-opt-' + i,
        role: 'option',
        'aria-selected': i === sel ? 'true' : 'false',
        dataset: { i: String(i) },
      }, [
        el('span', { class: 'ide-cmd-title', text: c.title }),
        c.meta ? el('span', { class: 'ide-cmd-key', text: c.meta }) : null,
        c.key ? el('span', { class: 'ide-cmd-key', text: c.key }) : null,
      ]));
    });
    box.appendChild(frag);
  }
  function placeholderFor(mode) {
    if (mode === 'cmd') return '输入命令…';
    if (mode === 'symbol') return '输入符号名…';
    if (mode === 'line') return '输入行号…';
    return '输入文件名快速打开…（@ 符号 / : 行号 / > 命令）';
  }

  function idePaletteOpen(mode) {
    const m = mode || 'file';
    store.patch({ open: true, mode: m, sel: 0, items: [] });
    const box = document.querySelector('#ide-cmd');
    const inp = document.querySelector('#ide-cmd-input');
    if (!box || !inp) return;
    box.classList.remove('hidden');
    inp.value = '';
    inp.placeholder = m === 'file'
      ? '输入文件名快速打开…（@ 符号 / : 行号 / > 命令）' : '输入命令…';
    inp.setAttribute('aria-expanded', 'true');
    inp.focus();
    idePaletteRender('', false);
  }
  function idePaletteClose() {
    const b = document.querySelector('#ide-cmd');
    if (b) b.classList.add('hidden');
    const inp = document.querySelector('#ide-cmd-input');
    if (inp) inp.setAttribute('aria-expanded', 'false');
    store.patch({ open: false });
  }
  function idePaletteMove(delta) {
    const st = store.get();
    const items = st.items || [];
    if (!items.length) return;
    const next = Math.min(items.length - 1, Math.max(0, st.sel + delta));
    if (next === st.sel) return;
    store.patch({ sel: next });
    syncActive(document.querySelector('#ide-cmd-list'), document.querySelector('#ide-cmd-input'), next);
  }
  function idePaletteRender(q, keepSelection) {
    const box = document.querySelector('#ide-cmd-list');
    const inp = document.querySelector('#ide-cmd-input');
    if (!box) return;
    bindListEvents(box);
    const raw = String(q || '');
    let mode = store.get().mode || 'file';
    let query = raw;
    if (mode === 'file' && raw.startsWith('>')) { mode = 'cmd'; query = raw.slice(1).trim(); }
    else if (mode === 'file' && raw.startsWith('@')) { mode = 'symbol'; query = raw.slice(1).trim(); }
    else if (mode === 'file' && raw.startsWith(':')) { mode = 'line'; query = raw.slice(1).trim(); }
    if (inp) inp.placeholder = placeholderFor(mode);
    let items = [];
    if (mode === 'line') {
      const n = parseInt(query, 10);
      if (Number.isFinite(n) && n > 0) {
        items = [{
          title: '跳转到第 ' + n + ' 行', run: () => {
            const ed = state.ideEditor;
            const model = ed && ed.getModel();
            if (!model) return;
            const line = Math.min(model.getLineCount(), n);
            ed.revealLineInCenter(line);
            ed.setPosition({ lineNumber: line, column: 1 });
            ed.focus();
          },
        }];
      }
    } else if (mode === 'symbol') {
      const syms = (typeof ideFileSymbolsNow === 'function' ? ideFileSymbolsNow() : [])
        .map((s) => ({ s: s, score: fuzzyScore(s.name, query) }))
        .filter((x) => x.score >= 0).sort((a, b) => b.score - a.score || a.s.line - b.s.line)
        .slice(0, 80);
      items = syms.map((x) => ({
        title: x.s.name, meta: 'L' + x.s.line, run: () => {
          const ed = state.ideEditor;
          if (!ed) return;
          ed.revealLineInCenter(x.s.line);
          ed.setPosition({ lineNumber: x.s.line, column: 1 });
          ed.focus();
        },
      }));
    } else if (mode === 'cmd') {
      const mru = mruList();
      items = K.commands.all().map((c) => {
        const score = fuzzyScore(c.title, query);
        if (score < 0) return null;
        const mi = mru.indexOf(c.title);
        return { c: c, score: score + (mi >= 0 ? Math.max(6, 24 - mi * 2) : 0) };
      }).filter(Boolean)
        .sort((a, b) => b.score - a.score).slice(0, 80)
        .map((x) => ({ title: x.c.title, key: x.c.key, mru: x.c.title, run: x.c.run }));
    } else {
      const sid = state.sessions.current;
      const rev = Number(state.ideTreeRev) || 0;
      const c = state.ideFileIndexCache;
      const idx = (c && c.sid === sid && c.rev === rev) ? c : null;
      if (!idx) {
        store.patch({ items: [], sel: 0 });
        clear(box);
        box.appendChild(el('div', { class: 'ide-empty', text: '正在读取文件列表…' }));
        fileIndexLoad().then((got) => {
          const boxNow = document.querySelector('#ide-cmd');
          const inpNow = document.querySelector('#ide-cmd-input');
          if (!got || !boxNow || boxNow.classList.contains('hidden')) return;
          idePaletteRender(inpNow ? inpNow.value : '', false);
        });
        return;
      }
      const files = idx.list;
      if (!query) {
        const recent = (typeof ideRecentList === 'function' ? ideRecentList() : []).filter((p) => idx.set.has(p));
        const seen = new Set(recent);
        items = recent.slice(0, 60).map((p) => ({ title: p, run: () => openIdeFile(p) }));
        for (let i = 0; i < files.length && items.length < 60; i += 1) {
          const p = files[i];
          if (seen.has(p)) continue;
          items.push({ title: p, run: () => openIdeFile(p) });
        }
      } else {
        const ql = String(query).toLowerCase();
        items = files.map((p, i) => ({ p: p, score: fuzzyScoreLower(idx.lower[i], ql) }))
          .filter((x) => x.score >= 0).sort((a, b) => b.score - a.score || a.p.length - b.p.length)
          .slice(0, 60).map((x) => ({ title: x.p, run: () => openIdeFile(x.p) }));
      }
    }
    let sel = keepSelection ? store.get().sel : 0;
    if (sel >= items.length) sel = 0;
    store.patch({ items: items, sel: sel });
    renderRows(box, items, sel);
    syncActive(box, inp, sel);
  }
  function idePaletteRun(i) {
    const st = store.get();
    const idx = (typeof i === 'number' && Number.isFinite(i)) ? i : st.sel;
    const it = (st.items || [])[idx];
    if (!it) return;
    idePaletteClose();
    try {
      if (it.mru) mruPush(it.mru);
      it.run();
    } catch (e) { /* 忽略：保持旧行为，命令失败不影响界面 */ }
  }

  window.idePaletteOpen = idePaletteOpen;
  window.idePaletteClose = idePaletteClose;
  window.idePaletteRender = idePaletteRender;
  window.idePaletteMove = idePaletteMove;
  window.idePaletteRun = idePaletteRun;
  K.palette = {
    open: idePaletteOpen,
    close: idePaletteClose,
    render: idePaletteRender,
    move: idePaletteMove,
    run: idePaletteRun,
    store: store,
  };
})();
