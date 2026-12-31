/* ============================================================
   命令与搜索中心（Ctrl / ⌘ K）—— UX-02
   ------------------------------------------------------------
   一条输入框统一找东西：
   - 范围页签：全部 / 命令 / 会话 / 设置 / 文件 / 知识（Tab / Shift+Tab 切换）；
     输入 `>` / `#` / `@` 可临时强制命令 / 会话 / 设置范围。
   - 模糊匹配 + 关键词高亮；最近使用置顶；空查询显示「最近使用 + 推荐」。
   - 会话范围覆盖全部会话（不再只取最近 8 条）；设置项包含设置页与字段
     （字段从设置 DOM 的 data-search 与设置搜索索引生成，设置页来自 SETTINGS_PAGES 元数据）。
   - 文件范围复用沙箱文件索引并在 IDE 打开；知识范围调用 /api/memory 搜索并跳到对应节点。
   - 各模块可通过 window.gmCommands.register / registerAll 注册自己的命令。
   - 只做「跳转 / 触发已有动作」，不新增业务能力，不改现有流程。
   ============================================================ */
'use strict';
(function () {
  const $ = (sel) => document.querySelector(sel);
  const palette = $('#palette');
  const input = $('#palette-input');
  const list = $('#palette-list');
  const scopesEl = $('#palette-scopes');
  const trigger = $('#btn-palette');
  if (!palette || !input || !list) return;
  const SU = window.gmSearch || {
    match: (text, q) => {
      const t = String(text == null ? '' : text).toLowerCase();
      const k = String(q == null ? '' : q).trim().toLowerCase();
      if (!k) return { score: 0, hits: [] };
      const i = t.indexOf(k);
      if (i < 0) return null;
      const hits = [];
      for (let x = 0; x < k.length; x += 1) hits.push(i + x);
      return { score: 40 - i, hits: hits };
    },
    highlightHtml: (text) => {
      const s = String(text == null ? '' : text);
      return typeof escapeHtml === 'function' ? escapeHtml(s) : s;
    },
  };
  const RECENT_KEY = 'gm.cmdCenter.recent.v1';
  const RECENT_MAX = 12;
  const QUERY_KEY = 'gm.cmdCenter.recentQueries.v1';
  const QUERY_MAX = 8;
  const ALL_SCOPES = [
    { id: 'all', label: '全部' }, { id: 'command', label: '命令' }, { id: 'session', label: '会话' },
    { id: 'notes', label: '笔记' }, { id: 'knowledge', label: '知识' }, { id: 'code', label: '代码' },
    { id: 'file', label: '文件' }, { id: 'settings', label: '设置' },
  ];
  const SCOPE_LABEL = { command: '命令', session: '会话', notes: '笔记', settings: '设置', file: '文件', knowledge: '知识', code: '代码' };
  const PREFIX_SCOPE = { '>': 'command', '#': 'session', '@': 'settings' };

  const view = {
    scope: 'all', active: 0, current: [], lastFocus: null,
    compiledAt: 0, fileLoading: false, fileError: '',
  };
  let fileCache = null;             // { sid, rev, list }
  const kCache = { query: '', items: [], loading: false, error: '', token: 0, done: false };
  let kTimer = 0;
  // UX-20 全库搜索：会话全文 / 笔记 / 代码索引（异步、按查询缓存、可重试）
  const sCache = { query: '', items: [], loading: false, error: '', token: 0, done: false };
  const nCache = { query: '', items: [], loading: false, error: '', token: 0, done: false };
  const cCache = { query: '', items: [], building: false, fallback: false, loading: false, error: '', token: 0, done: false };
  let sTimer = 0, nTimer = 0, cTimer = 0;
  function loadRecentQueries() {
    try {
      const arr = JSON.parse(localStorage.getItem(QUERY_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x.trim()).slice(0, QUERY_MAX) : [];
    } catch (e) { return []; }
  }
  function rememberQuery(q) {
    const query = String(q || '').trim();
    if (query.length < 2) return;
    const list = loadRecentQueries().filter((x) => x !== query);
    list.unshift(query);
    try { localStorage.setItem(QUERY_KEY, JSON.stringify(list.slice(0, QUERY_MAX))); } catch (e) { /* 忽略 */ }
  }
  function recentQueryItems() {
    return loadRecentQueries().map((q) => ({
      id: 'query:' + q, scope: 'query', group: '最近搜索', label: q, sub: '再次搜索',
      keywords: q, keepOpen: true,
      run: () => {
        input.value = q;
        view.active = 0;
        render();
        try { input.focus(); } catch (e) { /* 忽略 */ }
      },
    }));
  }

  /* ---------------- 命令注册表 ---------------- */
  const registry = new Map();
  function registerCommand(def) {
    if (!def || !def.label || typeof def.run !== 'function') return;
    const id = def.id ? String(def.id) : ('cmd:' + String(def.label));
    registry.set(id, Object.assign({ scope: 'command', group: '命令' }, def, { id: id, label: String(def.label) }));
  }
  function registerAll(listDefs) {
    (Array.isArray(listDefs) ? listDefs : []).forEach(registerCommand);
  }
  const getState = () => (typeof state !== 'undefined' ? state : null);
  function curSessionInfo() {
    const st = getState();
    const cur = (st && st.sessions && st.sessions.current) || '';
    const sessions = (st && st.sessions && st.sessions.sessions) || [];
    return { cur: cur, sessions: sessions, row: sessions.find((x) => x && x.id === cur) || null };
  }
  function shortTime(ts) {
    const n = Number(ts) || 0;
    if (!n) return '';
    const ms = n > 1e12 ? n : n * 1000;
    const d = new Date(ms);
    const now = new Date();
    const p = (x) => String(x).padStart(2, '0');
    const hm = p(d.getHours()) + ':' + p(d.getMinutes());
    if (d.toDateString() === now.toDateString()) return hm;
    const y = new Date(now.getTime() - 86400000);
    if (d.toDateString() === y.toDateString()) return '昨天 ' + hm;
    return p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function loadRecent() {
    try {
      const arr = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string').slice(0, RECENT_MAX) : [];
    } catch (e) { return []; }
  }
  function rememberRecent(it) {
    if (!it || !it.id || !it.scope) return;
    if (it.scope === 'file' || it.scope === 'knowledge') return;   // 路径 / 记忆条目按当前上下文解析，不跨环境记忆
    const listIds = loadRecent().filter((x) => x !== it.id);
    listIds.unshift(it.id);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(listIds.slice(0, RECENT_MAX))); } catch (e) { /* 忽略 */ }
  }

  /* ---------------- 各范围的数据源 ---------------- */
  function cmdItems() {
    return Array.from(registry.values()).map((c) => ({
      id: c.id, scope: 'command', group: c.group || '命令', label: c.label, sub: c.sub || '',
      keywords: [c.keywords || '', c.group || '', c.label].join(' '),
      key: c.key || '', pinned: !!c.pinned, run: c.run,
    }));
  }
  function sessionItems() {
    const info = curSessionInfo();
    return info.sessions.map((s) => {
      const cur = s.id === info.cur;
      const when = shortTime(s.updated_at);
      return {
        id: 'session:' + s.id, scope: 'session', group: cur ? '当前会话' : '全部会话',
        label: s.title || '新对话',
        sub: cur ? ('当前会话' + (when ? ' · ' + when : '')) : ('切换到此会话' + (when ? ' · ' + when : '')),
        keywords: [s.title || '', cur ? '当前会话 current' : '会话 session'].join(' '),
        run: () => { if (!cur && typeof selectSession === 'function') return selectSession(s.id); },
      };
    });
  }
  function settingsPageTitle(paneId) {
    if (typeof SETTINGS_PAGES !== 'undefined' && Array.isArray(SETTINGS_PAGES)) {
      const hit = SETTINGS_PAGES.find((p) => (p.panes || []).indexOf(paneId) >= 0);
      if (hit) return hit.title || hit.id;
    }
    const nav = document.querySelector('#modal .settings-nav .snav-btn[data-tab="' + paneId + '"]');
    return nav ? (nav.textContent || '').trim() : paneId;
  }
  function paneToPage(paneId) {
    if (typeof settingsPageOfPane === 'function') {
      try { return settingsPageOfPane(paneId); } catch (e) { /* 忽略 */ }
    }
    if (typeof SETTINGS_PAGES !== 'undefined' && Array.isArray(SETTINGS_PAGES)) {
      const hit = SETTINGS_PAGES.find((p) => (p.panes || []).indexOf(paneId) >= 0);
      if (hit) return hit.id;
    }
    return paneId;
  }
  function settingsItems() {
    const out = [];
    const pages = (typeof SETTINGS_PAGES !== 'undefined' && Array.isArray(SETTINGS_PAGES)) ? SETTINGS_PAGES : [];
    if (pages.length) {
      pages.forEach((p) => {
        out.push({
          id: 'settings-page:' + p.id, scope: 'settings', group: '设置页',
          label: '设置：' + (p.title || p.id),
          sub: p.desc || ('打开设置页 · ' + p.id),
          keywords: [p.title, p.desc, p.group, p.id, (p.panes || []).join(' ')].join(' '),
          run: () => openSettingsTarget(p.id, null),
        });
      });
    } else {
      document.querySelectorAll('#modal .settings-nav .snav-btn').forEach((b) => {
        const tab = b.dataset.tab || '';
        const label = (b.textContent || '').trim();
        if (!tab || !label) return;
        out.push({
          id: 'settings-page:' + tab, scope: 'settings', group: '设置页',
          label: '设置：' + label, sub: '打开设置页', keywords: b.dataset.search || '',
          run: () => openSettingsTarget(tab, null),
        });
      });
    }
    const seen = new Set();
    const pushField = (el, paneHint) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      const paneEl = el.closest ? el.closest('.pane') : null;
      const paneId = (paneEl && paneEl.dataset.pane) || (paneHint ? paneToPage(paneHint) : '');
      const pageId = paneToPage(paneId) || paneId;
      if (!paneId && !pageId) return;
      const kw = String((el.dataset && el.dataset.search) || '');
      let title = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (title.length > 36) title = title.slice(0, 36) + '…';
      if (!title) title = kw.split(/\s+/)[0] || settingsPageTitle(pageId || paneId);
      const card = el.closest ? el.closest('.set-card') : null;
      let cardTitle = '';
      if (card) {
        const h = card.querySelector('.set-card-head, .set-group, h3, h4');
        if (h && h !== el && !h.contains(el)) {
          cardTitle = String(h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 24);
        }
      }
      const pageName = settingsPageTitle(pageId || paneId);
      out.push({
        id: 'settings-field:' + (paneId || pageId) + ':' + (kw || title).slice(0, 32),
        scope: 'settings', group: '设置项',
        label: title,
        sub: pageName + (cardTitle ? ' · ' + cardTitle : ''),
        keywords: [kw, title, pageName, cardTitle].join(' '),
        run: () => openSettingsTarget(paneId || pageId, el, {
          kw: kw, text: String(el.textContent || '').trim().slice(0, 40),
        }),
      });
    };
    document.querySelectorAll('#modal .pane [data-search]').forEach((el) => pushField(el, null));
    try {
      if (typeof settingsSearchIndex !== 'undefined' && Array.isArray(settingsSearchIndex)) {
        settingsSearchIndex.forEach((it) => { if (it && it.el && it.pane) pushField(it.el, it.pane); });
      }
    } catch (e) { /* 索引未建立时仅用 DOM 扫描 */ }
    return out;
  }
  function fileItemsFromCache(sid) {
    if (!fileCache || !Array.isArray(fileCache.list) || (sid && fileCache.sid !== sid)) return [];
    return fileCache.list.map((rel) => ({
      id: 'file:' + rel, scope: 'file', group: '文件', label: rel, sub: '在 IDE 中打开',
      keywords: rel, run: () => openFileInIde(rel),
    }));
  }
  function knowledgeItemsFromCache() {
    return kCache.items.map((it) => {
      const title = String(it.title || it.text || '').slice(0, 60) || '（无标题）';
      return {
        id: 'knowledge:' + (it.source || 'kb') + ':' + (it.source_id || it.kb_id || '') + ':' + title.slice(0, 20),
        scope: 'knowledge', group: '知识 / 记忆', label: title,
        sub: [it.source_name, it.type || 'fact', it.kb_name].filter(Boolean).join(' · ') || '知识库条目',
        keywords: [it.title || '', it.text || '', it.source_name || ''].join(' '),
        run: () => openKnowledgeHit(it),
      };
    });
  }

  /* ---------------- UX-20 逐 scope 结果 ---------------- */
  function sessionHitItems() {
    const out = [];
    sCache.items.forEach((s) => {
      const sid = String(s.id || '');
      const hits = Array.isArray(s.hits) ? s.hits : [];
      hits.forEach((h, i) => {
        out.push({
          id: 'sessionhit:' + sid + ':' + (h.index != null ? h.index : i),
          scope: 'session', group: '会话内容命中',
          label: s.title || '新对话',
          sub: (h.role ? (h.role === 'user' ? '你：' : 'AI：') : '') + String(h.snippet || '').slice(0, 120),
          keywords: [s.title || '', h.snippet || ''].join(' '),
          run: () => {
            if (typeof notifyJump === 'function') return notifyJump({ sessionId: sid, messageIndex: h.index });
            if (typeof selectSession === 'function') return selectSession(sid);
          },
        });
      });
    });
    return out.slice(0, 12);
  }
  function noteItemsFromCache() {
    return nCache.items.map((h, i) => ({
      id: 'note:' + (h.path || '') + ':' + (h.line || 0) + ':' + i,
      scope: 'notes', group: '笔记',
      label: h.name || h.path || '（无标题）',
      sub: (h.line ? '第 ' + h.line + ' 行 · ' : '')
        + String(h.snippet || '').replace(/\s+/g, ' ').slice(0, 110),
      keywords: [h.name || '', h.snippet || '', h.path || ''].join(' '),
      run: () => openNoteHit(h),
    })).slice(0, 20);
  }
  function codeItemsFromCache() {
    return cCache.items.map((it, i) => {
      const path = String(it.path || '');
      const line = Number(it.start) || 0;
      const snip = String(it.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      return {
        id: 'code:' + path + ':' + line + ':' + i,
        scope: 'code', group: '代码索引',
        label: path + (it.symbol ? ' · ' + it.symbol : ''),
        sub: '在 IDE 中打开' + (line ? ' · 第 ' + line + ' 行' : '') + (snip ? ' · ' + snip : ''),
        keywords: [path, it.symbol || '', it.snippet || ''].join(' '),
        run: () => openFileInIde(path, line),
      };
    }).slice(0, 20);
  }

  /* ---------------- 跨范围动作 ---------------- */
  function ensureGroup(kind, label) {
    if (typeof window.gmLoadGroup !== 'function') return Promise.resolve();
    return window.gmLoadGroup(kind).catch((e) => {
      if (typeof toast === 'function') toast((label || '模块') + '加载失败：' + ((e && e.message) || e), 'error');
      throw e;
    });
  }
  /* 设置页每次打开都可能重建动态面板：按描述（data-search + 文本）在当前 DOM 里重新找字段 */
  function findFreshSettingsField(target, hint) {
    if (!hint) return null;
    const modal = document.getElementById('modal');
    if (!modal) return null;
    const roots = [];
    const pane = modal.querySelector('.pane[data-pane="' + String(target || '').replace(/"/g, '') + '"]');
    if (pane) roots.push(pane);
    roots.push(modal);
    for (const root of roots) {
      const list = Array.from(root.querySelectorAll('[data-search]'));
      const exact = list.find((x) => String(x.dataset.search || '') === hint.kw
        && String(x.textContent || '').trim().slice(0, 40) === hint.text);
      if (exact) return exact;
    }
    for (const root of roots) {
      const list = Array.from(root.querySelectorAll('[data-search]'));
      const byKw = hint.kw ? list.find((x) => String(x.dataset.search || '') === hint.kw) : null;
      if (byKw) return byKw;
    }
    return null;
  }
  function scrollFlashSettingsEl(found) {
    if (!found) return;
    const det = found.closest ? found.closest('details') : null;
    if (det) det.open = true;
    const card = found.closest ? found.closest('.set-card') : null;
    if (card && typeof setCardCollapsed === 'function') setCardCollapsed(card, false, true);
    try { found.scrollIntoView({ block: 'center' }); } catch (e) { /* 忽略 */ }
    if (typeof flashSettingsTarget === 'function') flashSettingsTarget(found);
  }
  function openSettingsTarget(target, el, hint) {
    if (!target) return;
    const modal = document.getElementById('modal');
    const ready = () => {
      if (!modal || modal.classList.contains('hidden')) return false;
      if (typeof settingsLazyReady !== 'undefined' && !settingsLazyReady) return false;
      // 目标字段可能随所在 pane 暂时处于 detached 存储里：由 settingsJumpTo 先切页再挂回，
      // 所以这里不能要求 el 已连接，否则会一直等不到。
      return true;
    };
    const jump = (tries) => {
      if (ready()) {
        if (el && el.isConnected && typeof settingsJumpTo === 'function') {
          settingsJumpTo(target, el);
          return;
        }
        if (typeof settingsJumpTo === 'function') settingsJumpTo(target, null);
        else if (typeof setSettingsTab === 'function') setSettingsTab(target);
        // 面板重挂后按描述找回对应字段并滚动高亮（两次 rAF：等 setSettingsTab 的铺排完成）
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (!hint) return;
          const found = findFreshSettingsField(target, hint);
          if (found) scrollFlashSettingsEl(found);
        }));
        return;
      }
      if (tries <= 0) {
        if (typeof settingsJumpTo === 'function') settingsJumpTo(target, (el && el.isConnected) ? el : null);
        else if (typeof openModal === 'function') openModal({ tab: target });
        return;
      }
      setTimeout(() => jump(tries - 1), 50);
    };
    if (typeof openModal === 'function') openModal({ tab: target });
    else if (window.gmOpenSettings) window.gmOpenSettings({ tab: target });
    setTimeout(() => jump(60), 30);
  }
  async function openFileInIde(rel, line) {
    if (!rel) return;
    try { if (typeof setUiMode === 'function') await setUiMode('ide'); } catch (e) { /* 下面仍有加载兜底 */ }
    if (typeof openIdeFile !== 'function') {
      try { await ensureGroup('ide', '工作区'); } catch (e) { return; }
    }
    if (typeof openIdeFile === 'function') {
      const p = openIdeFile(rel);
      const reveal = () => {
        if (line && typeof ideRevealLine === 'function') {
          try { ideRevealLine(rel, Number(line)); } catch (e) { /* 定位失败仍停在文件顶部 */ }
        }
      };
      if (p && typeof p.then === 'function') return p.then(reveal, () => { /* 打开失败由 openIdeFile 提示 */ });
      reveal();
    } else if (typeof toast === 'function') toast('工作区尚未就绪，请切到 IDE 后重试', 'error');
  }
  async function openNoteHit(hit) {
    if (!hit || !hit.path) return;
    try { if (typeof setUiMode === 'function') await setUiMode('solo'); } catch (e) { /* 忽略 */ }
    if (typeof openNotesModal !== 'function') {
      try { await ensureGroup('notes', '笔记库'); } catch (e) { return; }
    }
    if (typeof openNotesModal === 'function') {
      try { await openNotesModal(); } catch (e) { /* 弹窗已开或打开失败时仍尝试载入笔记 */ }
    }
    if (typeof openNote === 'function') {
      try { await openNote(hit.path); } catch (e) {
        if (typeof toast === 'function') toast('打开笔记失败：' + ((e && e.message) || e), 'error');
      }
    } else if (typeof toast === 'function') toast('笔记模块尚未就绪，请重试', 'error');
  }
  async function openKnowledgeHit(it) {
    if (!it) return;
    try { if (typeof setUiMode === 'function') await setUiMode('solo'); } catch (e) { /* 忽略 */ }
    if (typeof openKbModal !== 'function') {
      try { await ensureGroup('knowledge', '知识库'); } catch (e) { return; }
    }
    if (typeof openKbModal !== 'function') { toast('知识库尚未就绪', 'error'); return; }
    const key = it.source === 'session' ? 'session' : (it.kb_id || 'session');
    try {
      await openKbModal(key);
      if (typeof kbOpenNode === 'function') await kbOpenNode(key, it.source_id);
    } catch (e) { toast('打开知识条目失败：' + ((e && e.message) || e), 'error'); }
  }
  function openKnowledgeTool() {
    const go = () => {
      const b = document.getElementById('btn-kb');
      if (b) b.click();
      else if (typeof openKbModal === 'function') openKbModal('session');
    };
    if (typeof openKbModal === 'function') { go(); return; }
    return ensureGroup('knowledge', '知识库').then(go, () => { /* 失败提示已由 ensureGroup 给出并记入通知中心 */ });
  }
  function openNotesTool() {
    const go = () => {
      const b = document.getElementById('btn-notes');
      if (b) b.click();
      else if (typeof openNotesModal === 'function') openNotesModal();
    };
    if (typeof openNotesModal === 'function') { go(); return; }
    return ensureGroup('notes', '笔记库').then(go, () => { /* 失败提示已由 ensureGroup 给出并记入通知中心 */ });
  }
  function exportDiagnosticsTool() {
    if (typeof exportDiagnostics === 'function') return exportDiagnostics();
    return ensureGroup('settings', '设置模块').then(() => {
      if (typeof exportDiagnostics === 'function') exportDiagnostics();
      else if (typeof toast === 'function') toast('诊断导出暂不可用', 'error');
    }, () => { /* 失败提示已由 ensureGroup 给出并记入通知中心 */ });
  }
  function registerBaseCommands() {
    const click = (id) => { const b = document.getElementById(id); if (b) b.click(); };
    const mode = (m) => () => { if (typeof setUiMode === 'function') return setUiMode(m); };
    registerAll([
      { id: 'cmd:workspace:solo', label: '工作区：对话（Solo）', sub: '切到 Solo 对话工作区', group: '工作区', keywords: 'solo 对话 聊天 工作区', run: mode('solo') },
      { id: 'cmd:workspace:ide', label: '工作区：IDE', sub: '连续读改项目的代码工作区', group: '工作区', keywords: 'ide 代码 工作区', run: mode('ide') },
      { id: 'cmd:workspace:hall', label: '工作区：功能大厅', sub: '数学 / 模拟盘 / 面试 / 游戏等互动模块', group: '工作区', keywords: 'hall 大厅 游戏 模块', run: mode('hall') },
      { id: 'cmd:workspace:work', label: '工作区：工作台', sub: '今日 / 任务 / 产物 / 日程', group: '工作区', keywords: 'work 工作台 任务 日程 产物', run: mode('work') },
      { id: 'cmd:plugins', label: '插件市场', sub: 'Python 插件 / MCP / 发现', group: '工作区', keywords: 'plugin mcp 插件 市场', run: mode('plugins') },
      { id: 'cmd:pending', label: '打开待处理', sub: '待审批 / 待回答 / 失败任务', group: '操作', keywords: 'pending 待处理 审批 提问 待办', pinned: true, run: () => { if (typeof notifyCenterOpen === 'function') notifyCenterOpen('pending'); } },
      { id: 'cmd:new-session', label: '新建对话', sub: '立即开始一条新会话', group: '操作', keywords: 'new chat 会话 新建', pinned: true, run: () => { if (typeof newSession === 'function') return newSession(); } },
      { id: 'cmd:search-session', label: '搜索会话', sub: '按标题 / 内容搜索历史会话', group: '操作', keywords: 'search session 查找 会话', pinned: true, run: () => { if (typeof ssOpen === 'function') ssOpen(); } },
      { id: 'cmd:open-settings', label: '打开设置', sub: '设置中心', group: '操作', keywords: 'settings 设置 配置 偏好', pinned: true, run: () => { if (typeof openModal === 'function') openModal({}); else click('btn-settings'); } },
      { id: 'cmd:theme', label: '切换界面主题', sub: '浅色 / 深色', group: '操作', keywords: 'theme 主题 深色 浅色 外观', pinned: true, run: () => click('btn-theme') },
      { id: 'cmd:inspector', label: '打开检查器', sub: '概览 / 今日 / 计划 / 变更 / 工具 / 旁注', group: '操作', keywords: 'inspector 检查器 计划 变更', run: () => { if (window.uiShell) window.uiShell.toggleInspector(); } },
      { id: 'cmd:notify-dnd', label: '切换免打扰', sub: '只记录到通知中心，不出声、不弹横幅', group: '操作', keywords: 'dnd 免打扰 静音 通知', run: () => { if (typeof notifyCfg === 'function' && typeof setNotifyDnd === 'function') return setNotifyDnd(!notifyCfg().dnd); } },
      { id: 'cmd:kb', label: '知识库 / 记忆图谱', sub: '打开知识库', group: '工具', keywords: 'knowledge kb 知识库 记忆 图谱', run: openKnowledgeTool },
      { id: 'cmd:notes', label: '笔记库', sub: 'Markdown 笔记 + 双链 + 图谱', group: '工具', keywords: 'notes 笔记 markdown', run: openNotesTool },
      { id: 'cmd:hk', label: '快捷键一览', sub: '查看与修改快捷键', group: '工具', keywords: 'hotkey 快捷键 按键', run: () => { const b = document.getElementById('hk-panel'); if (typeof hkPanelOpen === 'function') hkPanelOpen(true); else if (b) b.classList.remove('hidden'); } },
      { id: 'cmd:reload', label: '刷新页面', sub: '重新载入界面', group: '工具', keywords: 'reload 刷新', run: () => click('btn-reload') },
      { id: 'cmd:diagnostics', label: '导出诊断包', sub: '系统维护 · 导出现场诊断信息', group: '工具', keywords: 'diagnose 诊断 导出 排查', run: exportDiagnosticsTool },
    ]);
  }
  registerBaseCommands();

  /* ---------------- 异步数据：文件索引 / 知识搜索 ---------------- */
  function scopeEnabled(id) {
    if (id === 'file' || id === 'code') {
      const info = curSessionInfo();
      return !!(info.row && info.row.sandbox);
    }
    return ALL_SCOPES.some((s) => s.id === id);
  }
  function visibleScopes() {
    return ALL_SCOPES.filter((s) => s.id !== 'file' || scopeEnabled('file'));
  }
  async function ensureFileIndex(force) {
    const info = curSessionInfo();
    if (!info.cur || !info.row || !info.row.sandbox) { fileCache = null; return; }
    const st = getState();
    const rev = Number(st && st.ideTreeRev) || 0;
    if (!force && fileCache && fileCache.sid === info.cur && fileCache.rev === rev) return;
    const shared = st && st.ideFileIndexCache;
    if (!force && shared && shared.sid === info.cur && shared.rev === rev && Array.isArray(shared.list)) {
      fileCache = { sid: info.cur, rev: rev, list: shared.list.slice() };
      return;
    }
    if (view.fileLoading) return;
    view.fileLoading = true;
    view.fileError = '';
    if (!palette.classList.contains('hidden')) render();
    try {
      const r = await api('/api/sandbox/files', { session_id: info.cur });
      if (!r || !r.ok) throw new Error((r && r.error) || '读取失败');
      fileCache = { sid: info.cur, rev: rev, list: Array.isArray(r.files) ? r.files.map(String) : [] };
    } catch (e) {
      view.fileError = String((e && e.message) || e);
    } finally {
      view.fileLoading = false;
      if (!palette.classList.contains('hidden')) render();
    }
  }
  function scheduleKnowledgeSearch(q) {
    const query = String(q || '').trim();
    if (query.length < 2) {
      kCache.query = ''; kCache.items = []; kCache.loading = false; kCache.error = ''; kCache.done = false;
      return;
    }
    if (query === kCache.query && (kCache.loading || kCache.items.length || kCache.error || kCache.done)) return;
    clearTimeout(kTimer);
    kCache.query = query;
    kCache.loading = true;
    kCache.error = '';
    kCache.done = false;
    kCache.items = [];
    kTimer = setTimeout(async () => {
      const token = ++kCache.token;
      try {
        const r = await api('/api/memory', { op: 'search', query: query, limit: 12 });
        if (token !== kCache.token) return;
        kCache.items = (r && Array.isArray(r.items)) ? r.items : [];
      } catch (e) {
        if (token !== kCache.token) return;
        kCache.items = [];
        kCache.error = String((e && e.message) || e);
      } finally {
        if (token === kCache.token) {
          kCache.loading = false;
          kCache.done = true;
          if (!palette.classList.contains('hidden')) render();
        }
      }
    }, 180);
  }

  function clearSearchCache(c) {
    c.query = ''; c.items = []; c.loading = false; c.error = ''; c.done = false;
    if ('building' in c) { c.building = false; c.fallback = false; }
  }
  function scheduleSessionSearch(q) {
    const query = String(q || '').trim();
    if (query.length < 2) { clearSearchCache(sCache); return; }
    if (query === sCache.query && (sCache.loading || sCache.items.length || sCache.error || sCache.done)) return;
    clearTimeout(sTimer);
    sCache.query = query; sCache.loading = true; sCache.error = ''; sCache.done = false; sCache.items = [];
    sTimer = setTimeout(async () => {
      const token = ++sCache.token;
      try {
        const r = await api('/api/session/search', { q: query });
        if (token !== sCache.token) return;
        sCache.items = (r && Array.isArray(r.items)) ? r.items : [];
      } catch (e) {
        if (token !== sCache.token) return;
        sCache.items = [];
        sCache.error = String((e && e.message) || e);
      } finally {
        if (token === sCache.token) {
          sCache.loading = false;
          sCache.done = true;
          if (!palette.classList.contains('hidden')) render();
        }
      }
    }, 220);
  }
  function scheduleNotesSearch(q) {
    const query = String(q || '').trim();
    if (query.length < 2) { clearSearchCache(nCache); return; }
    if (query === nCache.query && (nCache.loading || nCache.items.length || nCache.error || nCache.done)) return;
    clearTimeout(nTimer);
    nCache.query = query; nCache.loading = true; nCache.error = ''; nCache.done = false; nCache.items = [];
    nTimer = setTimeout(async () => {
      const token = ++nCache.token;
      try {
        const r = await api('/api/notes/search', { q: query });
        if (token !== nCache.token) return;
        nCache.items = (r && Array.isArray(r.hits)) ? r.hits : [];
      } catch (e) {
        if (token !== nCache.token) return;
        nCache.items = [];
        nCache.error = String((e && e.message) || e);
      } finally {
        if (token === nCache.token) {
          nCache.loading = false;
          nCache.done = true;
          if (!palette.classList.contains('hidden')) render();
        }
      }
    }, 220);
  }
  function scheduleCodeSearch(q) {
    const query = String(q || '').trim();
    const info = curSessionInfo();
    if (query.length < 2 || !info.cur || !scopeEnabled('code')) { clearSearchCache(cCache); return; }
    if (query === cCache.query && (cCache.loading || cCache.items.length || cCache.error || cCache.building || cCache.done)) return;
    clearTimeout(cTimer);
    cCache.query = query; cCache.loading = true; cCache.error = ''; cCache.done = false;
    cCache.items = []; cCache.building = false; cCache.fallback = false;
    cTimer = setTimeout(async () => {
      const token = ++cCache.token;
      try {
        const r = await api('/api/codeindex/search', { session_id: info.cur, query: query, limit: 20 });
        if (token !== cCache.token) return;
        if (r && r.building) { cCache.building = true; cCache.items = []; }
        else if (r && r.error) { cCache.error = String(r.error); cCache.items = []; }
        else {
          cCache.items = (r && Array.isArray(r.items)) ? r.items : [];
          cCache.fallback = !!(r && r.fallback);
        }
      } catch (e) {
        if (token !== cCache.token) return;
        cCache.items = [];
        cCache.error = String((e && e.message) || e);
      } finally {
        if (token === cCache.token) {
          cCache.loading = false;
          cCache.done = true;
          if (!palette.classList.contains('hidden')) render();
        }
      }
    }, 260);
  }

  /* ---------------- 查询解析与结果计算 ---------------- */
  function parseQuery() {
    const raw = input.value || '';
    let scope = visibleScopes().some((s) => s.id === view.scope) ? view.scope : 'all';
    let q = raw.trim();
    const m = /^([>#@])\s*(.*)$/.exec(q);
    if (m && scope === 'all') {
      const mapped = PREFIX_SCOPE[m[1]];
      if (mapped) { scope = mapped; q = m[2].trim(); }
    }
    return { scope: scope, q: q, raw: raw };
  }
  function computeItems(effScope, q, notes) {
    const include = (sc) => effScope === 'all' || effScope === sc;
    const info = curSessionInfo();
    const candidates = [];
    if (include('command')) candidates.push.apply(candidates, cmdItems());
    if (include('session')) {
      candidates.push.apply(candidates, sessionItems());
      if (q.length >= 2 && sCache.query === q && sCache.items.length) {
        candidates.push.apply(candidates, sessionHitItems());
      }
    }
    if (include('notes') && q.length >= 2 && nCache.query === q && nCache.items.length) {
      candidates.push.apply(candidates, noteItemsFromCache());
    }
    if (include('settings')) candidates.push.apply(candidates, settingsItems());
    if (include('file') && scopeEnabled('file')) {
      candidates.push.apply(candidates, fileItemsFromCache(info.cur));
    }
    if (include('knowledge') && q.length >= 2 && kCache.query === q && kCache.items.length) {
      candidates.push.apply(candidates, knowledgeItemsFromCache());
    }
    if (include('code') && q.length >= 2 && cCache.query === q && cCache.items.length) {
      candidates.push.apply(candidates, codeItemsFromCache());
    }
    // 异步 / 空状态说明
    const wantFiles = effScope === 'file' || (effScope === 'all' && q.length > 0 && scopeEnabled('file'));
    if (wantFiles) {
      const hasCache = !!(fileCache && fileCache.sid === info.cur);
      if (view.fileError && !hasCache && !view.fileLoading) {
        notes.push({ html: '读取文件列表失败：' + SU.highlightHtml(view.fileError) + ' · <button type="button" class="palette-link" data-act="retry-files">重试</button>' });
      } else if (view.fileLoading && !hasCache) {
        notes.push('正在读取文件列表…');
      } else if (!hasCache && !fileCache) {
        notes.push('当前会话没有沙箱目录，无法搜索文件');
      }
    }
    const wantKb = effScope === 'knowledge' || (effScope === 'all' && q.length >= 2);
    if (wantKb) {
      if (kCache.loading && kCache.query === q) notes.push('正在搜索知识库 / 记忆…');
      else if (kCache.error && kCache.query === q) {
        notes.push({ html: '搜索知识库失败：' + SU.highlightHtml(kCache.error) + ' · <button type="button" class="palette-link" data-act="retry-kb">重试</button>' });
      } else if (effScope === 'knowledge' && q.length < 2) {
        notes.push('输入至少 2 个字符搜索知识库与记忆（标题、正文、来源）');
      }
    }
    if (effScope === 'file' && q && scopeEnabled('file') && fileCache && fileCache.sid === info.cur && !fileCache.list.length) {
      notes.push('沙箱目录里还没有文件');
    }
    // UX-20：会话全文 / 笔记 / 代码索引 的加载态、失败重试与空态提示
    const wantSessionFull = (effScope === 'session' || (effScope === 'all' && q.length >= 2));
    if (wantSessionFull) {
      if (sCache.loading && sCache.query === q) notes.push('正在搜索会话内容…');
      else if (sCache.error && sCache.query === q) {
        notes.push({ html: '搜索会话内容失败：' + SU.highlightHtml(sCache.error) + ' · <button type="button" class="palette-link" data-act="retry-session">重试</button>' });
      } else if (effScope === 'session' && q.length === 1) {
        notes.push('输入至少 2 个字符同时搜索会话正文（当前只匹配标题）');
      } else if (effScope === 'session' && q.length >= 2 && sCache.query === q && !sCache.loading
        && !sCache.error && !sCache.items.some((x) => (x.hits || []).length)) {
        notes.push('会话正文里没有匹配的内容');
      }
    }
    const wantNotes = effScope === 'notes' || (effScope === 'all' && q.length >= 2);
    if (wantNotes) {
      if (nCache.loading && nCache.query === q) notes.push('正在搜索笔记…');
      else if (nCache.error && nCache.query === q) {
        notes.push({ html: '搜索笔记失败：' + SU.highlightHtml(nCache.error) + ' · <button type="button" class="palette-link" data-act="retry-notes">重试</button>' });
      } else if (effScope === 'notes' && q.length < 2) {
        notes.push('输入至少 2 个字符搜索笔记（标题、正文与路径）');
      } else if (effScope === 'notes' && q.length >= 2 && nCache.query === q && !nCache.loading && !nCache.error && !nCache.items.length) {
        notes.push('没有匹配的笔记');
      }
    }
    const wantCode = effScope === 'code' || (effScope === 'all' && q.length >= 2 && scopeEnabled('code'));
    if (wantCode) {
      if (!scopeEnabled('code')) {
        if (effScope === 'code') notes.push('当前会话没有沙箱目录，无法搜索代码索引');
      } else if (effScope === 'code' && q.length < 2) {
        notes.push('输入至少 2 个字符搜索代码索引（语义 + 关键词，结果可在 IDE 中打开）');
      } else if (cCache.loading && cCache.query === q) notes.push('正在搜索代码索引…');
      else if (cCache.error && cCache.query === q) {
        notes.push({ html: '搜索代码索引失败：' + SU.highlightHtml(cCache.error) + ' · <button type="button" class="palette-link" data-act="retry-code">重试</button>' });
      } else if (cCache.building && cCache.query === q) {
        notes.push('代码索引正在构建，稍后再试一次');
      } else if (effScope === 'code' && q.length >= 2 && cCache.query === q && !cCache.loading
        && !cCache.error && !cCache.building && !cCache.items.length) {
        notes.push('代码索引里没有匹配的片段（可先用关键词搜索，或在 IDE 中重建索引）');
      }
    }
    if (!q) {
      if (effScope === 'all') {
        const out = recentQueryItems();
        const used = new Set(out.map((x) => x.id));
        const pick = (it, group) => {
          if (used.has(it.id)) return;
          used.add(it.id);
          out.push(Object.assign({}, it, { group: group }));
        };
        loadRecent().forEach((id) => {
          const it = candidates.find((x) => x.id === id);
          if (it) pick(it, '最近使用');
        });
        candidates.filter((x) => x.scope === 'command' && x.pinned).forEach((x) => pick(x, '推荐'));
        candidates.filter((x) => x.scope === 'command' && !used.has(x.id))
          .forEach((x) => pick(x, x.group || '命令'));
        candidates.filter((x) => x.scope === 'settings' && x.group === '设置页' && !used.has(x.id))
          .forEach((x) => pick(x, '设置页'));
        candidates.filter((x) => x.scope === 'session' && x.group === '当前会话' && !used.has(x.id))
          .forEach((x) => pick(x, '当前会话'));
        return out;
      }
      if (effScope === 'file') {
        // 无查询时给出全部文件（最多 80 条），有查询再模糊筛选
        return recentQueryItems().concat(candidates.map((it) => Object.assign({}, it, { group: '' })).slice(0, 80));
      }
      if (effScope === 'settings') {
        const pages = candidates.filter((x) => x.group === '设置页');
        const fields = candidates.filter((x) => x.group !== '设置页');
        return recentQueryItems().concat(pages.concat(fields).slice(0, 120));
      }
      return recentQueryItems().concat(candidates);
    }
    const recent = loadRecent();
    const recentRank = new Map(recent.map((id, i) => [id, i]));
    const scored = [];
    candidates.forEach((it) => {
      let m = SU.match(it.label, q);
      let hits = null;
      let subHits = null;
      let score = 0;
      if (m) {
        score = m.score;
        hits = m.hits;
      } else {
        const km = SU.match(it.keywords || '', q);
        if (km) {
          score = km.score * 0.5 - 8;
        } else {
          const sm = SU.match(it.sub || '', q);
          if (!sm) return;
          score = sm.score * 0.4 - 20;
          subHits = sm.hits;
        }
        score -= 6;
      }
      score += 2;
      if (recentRank.has(it.id)) score += Math.max(4, 14 - (recentRank.get(it.id) || 0));
      if (it.pinned) score += 2;
      scored.push({ it: it, score: score, hits: hits, subHits: subHits });
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 80).map((x) => Object.assign({}, x.it, {
      hits: x.hits, subHits: x.subHits, group: '',
    }));
  }

  /* ---------------- 渲染 ---------------- */
  function renderScopes(activeScope) {
    if (!scopesEl) return;
    scopesEl.innerHTML = '';
    visibleScopes().forEach((sc) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'palette-scope' + (sc.id === activeScope ? ' active' : '');
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', sc.id === activeScope ? 'true' : 'false');
      b.textContent = sc.label;
      b.onclick = () => {
        view.scope = sc.id;
        input.value = input.value.replace(/^[>#@]\s*/, '');
        view.active = 0;
        render();
        try { input.focus(); } catch (e) { /* 忽略 */ }
      };
      scopesEl.appendChild(b);
    });
  }
  function syncActive() {
    const rows = list.querySelectorAll('.palette-item');
    rows.forEach((row, i) => {
      const on = i === view.active;
      row.classList.toggle('active', on);
      row.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const act = rows[view.active];
    if (act) {
      input.setAttribute('aria-activedescendant', act.id || '');
      if (act.scrollIntoView) { try { act.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ } }
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }
  function render() {
    if (palette.classList.contains('hidden')) return;
    const parsed = parseQuery();
    const effScope = parsed.scope;
    const q = parsed.q;
    if ((effScope === 'file' || (effScope === 'all' && q && scopeEnabled('file'))) && scopeEnabled('file')) {
      ensureFileIndex(false);
    }
    if ((effScope === 'knowledge' || effScope === 'all') && q.length >= 2) scheduleKnowledgeSearch(q);
    if ((effScope === 'session' || effScope === 'all') && q.length >= 2) scheduleSessionSearch(q);
    if ((effScope === 'notes' || effScope === 'all') && q.length >= 2) scheduleNotesSearch(q);
    if ((effScope === 'code' || effScope === 'all') && q.length >= 2 && scopeEnabled('code')) scheduleCodeSearch(q);
    const notes = [];
    const items = computeItems(effScope, q, notes);
    view.current = items;
    if (view.active >= items.length) view.active = Math.max(0, items.length - 1);
    if (view.active < 0) view.active = 0;
    renderScopes(effScope);
    list.innerHTML = '';
    notes.forEach((n) => {
      const d = document.createElement('div');
      d.className = 'palette-note';
      if (typeof n === 'string') d.textContent = n;
      else d.innerHTML = n.html || '';
      list.appendChild(d);
    });
    if (!items.length) {
      const p = document.createElement('p');
      p.className = 'palette-empty';
      p.textContent = q ? '没有匹配的结果' : '没有可显示的内容';
      list.appendChild(p);
      input.removeAttribute('aria-activedescendant');
      return;
    }
    let lastGroup = '';
    items.forEach((it, i) => {
      if (it.group && it.group !== lastGroup) {
        lastGroup = it.group;
        const g = document.createElement('div');
        g.className = 'palette-group';
        g.setAttribute('role', 'presentation');
        g.textContent = it.group;
        list.appendChild(g);
      }
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'palette-item' + (i === view.active ? ' active' : '');
      row.id = 'palette-opt-' + i;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', i === view.active ? 'true' : 'false');
      const body = document.createElement('span');
      body.className = 'pi-body';
      const b = document.createElement('b');
      b.innerHTML = SU.highlightHtml(it.label, it.hits);
      body.appendChild(b);
      if (it.sub) {
        const s = document.createElement('span');
        s.innerHTML = SU.highlightHtml(it.sub, it.subHits || []);
        body.appendChild(s);
      }
      const key = document.createElement('span');
      key.className = 'pi-key';
      key.textContent = it.key || SCOPE_LABEL[it.scope] || '';
      row.appendChild(body);
      row.appendChild(key);
      row.onmousemove = () => {
        if (view.active === i) return;
        view.active = i;
        syncActive();
      };
      row.onclick = () => runItem(it);
      list.appendChild(row);
    });
    input.setAttribute('aria-activedescendant', 'palette-opt-' + view.active);
    const act = list.querySelector('.palette-item.active');
    if (act && act.scrollIntoView) { try { act.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ } }
  }
  function runItem(it) {
    if (!it) return;
    if (it.keepOpen) {
      try { it.run(); } catch (e) { if (typeof toast === 'function') toast('执行失败：' + ((e && e.message) || e), 'error'); }
      return;
    }
    const parsed = parseQuery();
    if (parsed.q.length >= 2 && ['session', 'notes', 'knowledge', 'code', 'file'].indexOf(it.scope) >= 0) {
      rememberQuery(parsed.q);
    }
    close();
    rememberRecent(it);
    setTimeout(() => {
      try {
        const p = it.run();
        if (p && typeof p.catch === 'function') {
          p.catch((e) => { if (typeof toast === 'function') toast('执行失败：' + ((e && e.message) || e), 'error'); });
        }
      } catch (e) {
        if (typeof toast === 'function') toast('执行失败：' + ((e && e.message) || e), 'error');
      }
    }, 0);
  }

  /* ---------------- 打开 / 关闭 / 键盘 ---------------- */
  function hidePaletteUi() {
    palette.classList.add('hidden');
    input.removeAttribute('aria-activedescendant');
    input.setAttribute('aria-expanded', 'false');
  }
  function close() {
    // UX-09：统一浮层管理器负责 Esc 栈顶、焦点归还与背景 inert
    if (view.ov && !view.ov.isClosed()) { view.ov.close('api'); return; }
    view.ov = null;
    if (palette.classList.contains('hidden')) return;
    hidePaletteUi();
    const f = view.lastFocus;
    view.lastFocus = null;
    if (f && typeof f.focus === 'function' && document.contains(f)) {
      try { f.focus(); } catch (e) { /* 忽略 */ }
    }
  }
  function open(opts) {
    const o = opts || {};
    if (view.ov && !view.ov.isClosed()) {
      // 已打开（再次触发 Ctrl+K / 命令调用）：只更新查询与焦点，不重建浮层栈
      if (o.scope && visibleScopes().some((s) => s.id === o.scope)) view.scope = o.scope;
      if (o.query != null) input.value = String(o.query);
      view.active = 0;
      render();
      try { input.focus(); input.select(); } catch (e) { /* 忽略 */ }
      return;
    }
    view.lastFocus = document.activeElement;
    const scopes = visibleScopes();
    view.scope = (o.scope && scopes.some((s) => s.id === o.scope)) ? o.scope : 'all';
    view.active = 0;
    view.current = [];
    view.fileError = '';
    input.value = o.query != null ? String(o.query) : '';
    palette.classList.remove('hidden');
    input.setAttribute('aria-expanded', 'true');
    render();
    setTimeout(() => {
      try { input.focus(); input.select(); } catch (e) { /* 忽略 */ }
    }, 0);
    if (scopeEnabled('file')) ensureFileIndex(false);
    if (window.gmOverlay && !view.ov) {
      view.ov = window.gmOverlay.open({
        id: 'palette',
        root: palette,
        panel: palette.querySelector('.palette-card') || palette,
        initial: input,
        trap: true,
        inert: true,
        onClose: () => { view.ov = null; view.lastFocus = null; hidePaletteUi(); },
      });
    }
  }
  function moveActive(delta) {
    const n = view.current.length;
    if (!n) return;
    view.active = (view.active + delta + n) % n;
    syncActive();
  }
  function cycleScope(delta) {
    const scopes = visibleScopes();
    let i = scopes.findIndex((s) => s.id === view.scope);
    if (i < 0) i = 0;
    i = (i + delta + scopes.length) % scopes.length;
    view.scope = scopes[i].id;
    input.value = input.value.replace(/^[>#@]\s*/, '');
    view.active = 0;
    render();
    try { input.focus(); } catch (e) { /* 忽略 */ }
  }
  input.addEventListener('input', () => { view.active = 0; render(); });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveActive(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveActive(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runItem(view.current[view.active]);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      cycleScope(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  list.addEventListener('click', (e) => {
    const act = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
    if (!act) return;
    e.stopPropagation();
    if (act.dataset.act === 'retry-files') {
      view.fileError = '';
      ensureFileIndex(true);
    } else if (act.dataset.act === 'retry-kb') {
      kCache.query = '';
      kCache.error = '';
      kCache.done = false;
      render();
    } else if (act.dataset.act === 'retry-session') {
      sCache.query = ''; sCache.error = ''; sCache.done = false; render();
    } else if (act.dataset.act === 'retry-notes') {
      nCache.query = ''; nCache.error = ''; nCache.done = false; render();
    } else if (act.dataset.act === 'retry-code') {
      cCache.query = ''; cCache.error = ''; cCache.done = false; cCache.building = false; render();
    }
  });
  palette.addEventListener('mousedown', (e) => {
    if (e.target === palette) close();
  });
  if (trigger) trigger.onclick = () => open();
  // 窄屏底部导航的「工具」项：打开同一命令中心
  const railMore = $('#btn-rail-more');
  if (railMore) railMore.onclick = () => open();
  document.addEventListener('keydown', (e) => {
    // 输入框 / 编辑器 / 终端里不抢 Ctrl+K（Monaco 与原生输入各有自己的 Ctrl+K 语义）
    if ((typeof isTypingTarget === 'function' && isTypingTarget(e.target))
        || (typeof ideEditorFocused === 'function' && ideEditorFocused())) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (palette.classList.contains('hidden')) open();
      else close();
      return;
    }
    if (e.key === 'Escape' && !palette.classList.contains('hidden')) {
      e.preventDefault();
      close();
    }
  });

  window.gmCommands = {
    register: registerCommand,
    registerAll: registerAll,
    list: () => Array.from(registry.values()),
    has: (id) => registry.has(String(id)),
    run: (id) => {
      const c = registry.get(String(id));
      if (!c) return false;
      try { c.run(); } catch (e) { toast('执行失败：' + ((e && e.message) || e), 'error'); }
      return true;
    },
    open: (opts) => open(opts),
    close: close,
  };
  window.uiPalette = { open: open, close: close };
})();
