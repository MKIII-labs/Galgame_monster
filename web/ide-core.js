/* ---- 模式切换 ---- */
/* 顶层切换只做轻量淡入（不再快照 #main）；IDE 首次进入先给编辑器骨架，
   避免等 Monaco 时白屏。 */
/* IDE 重脚本按需加载：首屏只保留内核 / 审阅 / 编辑器基础，进入 IDE 前再拉 ide 组。 */
let ideGroupReady = false;
let _uiModeSeq = 0;
function ensureIdeGroup() {
  if (ideGroupReady || typeof window.gmLoadGroup !== 'function') return Promise.resolve();
  if (!ensureIdeGroup._p) {
    ensureIdeGroup._p = window.gmLoadGroup('ide')
      .catch((e) => { console.warn('[IDE] 脚本加载失败', e); })
      .then(() => { ideGroupReady = true; ensureIdeGroup._p = null; });
  }
  return ensureIdeGroup._p;
}
/* 非首屏面板的惰性挂载：HTML 里先放在 <template id="tpl-xxx">，首次进入再 clone。
   这样首屏少解析一批隐藏 DOM；挂载时机在模式切换前，绑定逻辑（workBind 等）照常执行。 */
function ensurePanelMounted(id) {
  const panel = document.getElementById(id);
  const tpl = document.getElementById('tpl-' + id);
  if (!panel || !tpl || panel.dataset.mounted) return false;
  panel.appendChild(tpl.content.cloneNode(true));
  panel.dataset.mounted = '1';
  try {
    panel.dispatchEvent(new CustomEvent('gm:panel-mounted', { bubbles: true, detail: { id: id } }));
  } catch (e) { /* 老浏览器忽略 */ }
  return true;
}
/* ============================================================
   分屏编辑分组（对齐 VS Code 的 editor group）
   ------------------------------------------------------------
   · state.ideGroups.left / right 各自保存 tabs / open / preview / editor / view；
   · state.ideOpen / ideTabList / ideEditor / idePreviewTab 用 getter 指向「当前分组」，
     这样保存、运行、脏标记、语言服务等既有代码不用逐个改；
   · 富视图（图片 / Markdown / 网页预览 / diff）是单例 DOM，显示到哪个分组就移动到
     哪个分组的 .ide-editor-wrap 下，因此两栏可以各显示不同类别的富视图。
   ============================================================ */
function ideGroupSelsFor(gid) {
  if (gid === 'left') {
    return { tabs: '#ide-tabs', crumbs: '#ide-crumbs', wrap: '.ide-pane[data-pane="left"] .ide-editor-wrap', host: '#ide-editor' };
  }
  if (gid === 'right') {
    return {
      tabs: '#ide-tabs-right', crumbs: '#ide-crumbs-right',
      wrap: '.ide-pane[data-pane="right"] .ide-editor-wrap', host: '#ide-editor-right',
    };
  }
  const s = String(gid || '').replace(/[^a-zA-Z0-9_-]/g, '') || 'g';
  return {
    tabs: '#ide-tabs-' + s, crumbs: '#ide-crumbs-' + s,
    wrap: '.ide-pane[data-pane="' + s + '"] .ide-editor-wrap', host: '#ide-editor-' + s,
  };
}
function ideMakeGroupState(id, sels) {
  return {
    id: id, tabs: [], pinned: [], open: '', activeItem: '', preview: '', editor: null,
    view: 'editor', md: false, mdActive: false, mdRel: '', mdEditMode: false, debugDecorations: [], loadingRel: '', viewStates: {},
    locked: false, reviewBarEl: null,
    tabsSel: sels.tabs, crumbsSel: sels.crumbs, wrapSel: sels.wrap, hostSel: sels.host,
  };
}
function ideGroupsInit() {
  if (state.ideGroups) return state.ideGroups;
  state.ideGroups = {
    left: ideMakeGroupState('left', ideGroupSelsFor('left')),
    right: ideMakeGroupState('right', ideGroupSelsFor('right')),
  };
  state.ideActiveGroup = 'left';
  state.ideSplit = false;
  const cur = () => state.ideGroups[state.ideActiveGroup] || state.ideGroups.left;
  const def = (key, get, set) => {
    try {
      Object.defineProperty(state, key, { configurable: true, enumerable: true, get: get, set: set });
    } catch (e) { /* 已定义则保持原样 */ }
  };
  def('ideTabList', () => cur().tabs, (v) => { cur().tabs = Array.isArray(v) ? v : []; });
  def('ideOpen', () => cur().open, (v) => { cur().open = v || ''; });
  def('ideEditor', () => cur().editor, (v) => { cur().editor = v || null; });
  def('idePreviewTab', () => cur().preview, (v) => { cur().preview = v || ''; });
  def('ideActiveItem', () => (cur().activeItem || cur().open || ''), (v) => { cur().activeItem = v || ''; });
  return state.ideGroups;
}
ideGroupsInit();
function ideCreateGroupState(gid) {
  const groups = ideGroupsInit();
  const id = String(gid || '').replace(/[^a-zA-Z0-9_-]/g, '') || 'left';
  if (groups[id]) return groups[id];
  groups[id] = ideMakeGroupState(id, ideGroupSelsFor(id));
  return groups[id];
}
function ideRemoveGroupState(gid) {
  const groups = ideGroupsInit();
  if (!groups[gid] || gid === 'left') return false;
  const g = groups[gid];
  if (g.editor) { try { g.editor.dispose(); } catch (e) { /* 忽略 */ } g.editor = null; }
  delete groups[gid];
  const pane = document.querySelector('.ide-pane[data-pane="' + gid + '"]');
  if (pane && pane.parentNode) pane.parentNode.removeChild(pane);
  if (state.ideActiveGroup === gid) state.ideActiveGroup = 'left';
  return true;
}
function ideGroup(gid) {
  const groups = ideGroupsInit();
  return groups[gid || state.ideActiveGroup] || groups.left;
}
function ideRdRootId(gid) {
  return gid === 'left' ? 'rd-root' : 'rd-root-' + String(gid || '').replace(/[^a-zA-Z0-9_-]/g, '');
}
function ideRdRootEl(gid) {
  if (window.Reader && typeof window.Reader.root === 'function') {
    const r = window.Reader.root(gid);
    if (r) return r;
  }
  return document.getElementById(ideRdRootId(gid));
}
function ideGroupWrap(gid) {
  const g = ideGroup(gid);
  if (!g) return null;
  if (g._wrapEl && g._wrapEl.isConnected) return g._wrapEl;
  const el = document.querySelector(g.wrapSel);
  if (el) g._wrapEl = el;
  return el;
}
function ideActiveWrap() { return ideGroupWrap(); }
function ideGroupOfWrap(el) {
  if (!el || !el.closest) return null;
  const pane = el.closest('.ide-pane');
  const id = pane && pane.dataset.pane;
  return id ? ideGroup(id) : null;
}
function ideGroupOfEditor(ed) {
  if (!ed) return null;
  const groups = ideGroupsInit();
  return Object.keys(groups).map((k) => groups[k]).find((g) => g.editor === ed) || null;
}
function ideEditorForModel(model) {
  if (!model) return null;
  const groups = ideGroupsInit();
  const g = Object.keys(groups).map((k) => groups[k]).find((x) => x.editor && x.editor.getModel() === model);
  return g ? g.editor : null;
}
function ideAnyGroupOpen(rel) {
  if (!rel) return false;
  const groups = ideGroupsInit();
  return Object.keys(groups).some((k) => (groups[k].tabs || []).includes(rel) || (groups[k].md && groups[k].mdRel === rel));
}
/* 切换当前分组：只做焦点/视觉同步，不重新打开文件，也不抢输入焦点 */
function ideSetActiveGroup(gid) {
  const groups = ideGroupsInit();
  const g = groups[gid];
  if (!g) return;
  const changed = state.ideActiveGroup !== gid;
  state.ideActiveGroup = gid;
  if (typeof rcSetGroup === 'function') rcSetGroup(gid);
  $$('.ide-pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === gid));
  if (typeof renderIdeTabs === 'function') renderIdeTabs();
  ideRenderCrumbs(g.open);
  ideUpdateStatus();
  if (typeof ideSyncTreeActive === 'function') ideSyncTreeActive();
  ideUpdateDiffBtn();
  ideUpdateActiveButtons(g.open);
  // 该分组上次选中的是 Markdown 预览标签：把预览节点搬回来并重画
  if (changed && g.md && g.mdActive && typeof ideMdShowContent === 'function') ideMdShowContent(g.id);
  ideWelcomeVisible(g.view === 'editor' && !g.open);
  if (changed && g.open) ideIntelOnOpen(g.open);
  if (typeof idePreviewOnGroupActivated === 'function') { try { idePreviewOnGroupActivated(gid); } catch (e) { /* 忽略 */ } }
  if (typeof ideLayoutSyncGroupActions === 'function') { try { ideLayoutSyncGroupActions(); } catch (e) { /* 忽略 */ } }
  if (typeof ideBrowserSyncBounds === 'function') ideBrowserSyncBounds();
}
/* 运行 / Markdown 预览按钮只跟「当前分组」的文件走 */
function ideUpdateActiveButtons(rel) {
  const runBtn = $('#ide-run-btn');
  if (runBtn) {
    const canTex = ideTexEligible(rel);
    const canPy = idePyEligible(rel);
    const canC = ideCEligible(rel);
    runBtn.classList.toggle('hidden', !(canTex || canPy || canC));
    const hkId = canTex ? 'ed.texBuild' : 'ed.runFile';
    const tip = canTex ? '编译 LaTeX' : (canPy ? '运行' : '编译并运行');
    const label = typeof ideHkText === 'function' ? ideHkText(hkId) : '';
    runBtn.dataset.hk = hkId;
    runBtn.dataset.tip = tip;
    runBtn.title = tip + (label ? '（' + label + '）' : '');
  }
  if (window.GMIDE && GMIDE.preview && typeof GMIDE.preview.syncButtons === 'function') {
    GMIDE.preview.syncButtons(rel);
  }
  if (typeof ideLayoutSyncGroupActions === 'function') { try { ideLayoutSyncGroupActions(); } catch (e) { /* 忽略 */ } }
}
/* 开合分屏：开时把当前文件复制到右栏（VS Code 的 Split Editor），关时把右栏标签并回左栏 */
function applyUiMode(mode) {
  const m = (mode === 'ide' || mode === 'hall' || mode === 'work' || mode === 'plugins') ? mode : 'solo';
  const prev = state.uiMode || '';
  const fb = m === 'ide' ? $('#ide-panel')
    : m === 'hall' ? $('#hall-panel')
    : m === 'work' ? $('#work-panel')
    : m === 'plugins' ? $('#plugins-panel')
    : document.querySelector('.chat-col');
  // 顶层模式切换不再用 View Transition：快照 #main 实测 300–440ms
  // （1440×900，Edge/Chromium；IDE 面板更重），直接切换 + 淡入约 22ms。
  // gmPageTransition 仍留给大厅 / 工作台的内部页面切换。
  applyUiModeNow(m);
  if (typeof ideBrowserSyncBounds === 'function') ideBrowserSyncBounds();
  if (prev && prev !== m) {
    if (typeof gmPageIn === 'function') gmPageIn(fb);
  }
  // 首次进 IDE：Monaco 还没就绪时先铺骨架（ideInitOnce 里加载完再清）
  if (m === 'ide' && !state.ideMonaco && typeof gmSkeleton === 'function') {
    const ed = $('#ide-editor');
    if (ed) gmSkeleton(ed, 6);
  }
}
function applyUiModeNow(m) {
  // IDE / 工作台面板是惰性挂载的：先 clone 再查节点 / 切换显隐
  if (m === 'ide') ensurePanelMounted('ide-panel');
  if (m === 'work') ensurePanelMounted('work-panel');
  // 切模式时收起全屏看图浮层，否则它会盖在别的模式上
  if (typeof imgZoomClose === 'function') imgZoomClose();
  const prevMode = state.uiMode;
  state.uiMode = m;
  // 模式往返保留聊天阅读位置：大厅/工作台/插件会把聊天列 display:none，
  // 滚动容器的 scrollTop 可能归零，长会话切回来会跳回顶部。离开前先存，回来再还原。
  const chatEl = $('#chat');
  const nonChatMode = (mode) => mode === 'hall' || mode === 'work' || mode === 'plugins';
  if (chatEl && (prevMode === 'solo' || prevMode === 'ide') && nonChatMode(m)) {
    try { window.__gmChatScrollY = chatEl.scrollTop; } catch (e) { /* 忽略 */ }
  }
  // 从工作台/大厅切回对话页时刷新今日概览；启动时同一模式不重复拉。
  if (prevMode && prevMode !== m && (m === 'solo' || m === 'ide') && typeof window.gmTodayRefresh === 'function') {
    window.gmTodayRefresh(120);
  }
  // 首帧占位 / IDE 专属布局都按 html[data-ui-mode] 取样式；boot 时由内联脚本写入，
  // 运行中切模式必须同步更新，否则新进入 IDE 的窗口拿不到这些规则（如 rail 48）。
  document.documentElement.setAttribute('data-ui-mode', m);
  // 记住上次模式：<head> 内联脚本据此在首帧前恢复会话侧栏状态
  try { localStorage.setItem('gm.uiMode', m); } catch (e) { /* 隐私模式 */ }
  // 会话侧栏按模式切换：Solo 展开，其余模式默认收起（见 init.js 的会话侧栏策略）。
  // 放在面板初始化之前，IDE 首次量尺寸时就是正确的宽度。
  if (typeof window.gmSidebarSync === 'function') window.gmSidebarSync(m);
  const main = $('#main');
  if (main) {
    main.classList.toggle('ide-mode', m === 'ide');
    main.classList.toggle('hall-mode', m === 'hall');
    main.classList.toggle('work-mode', m === 'work');
    main.classList.toggle('plugins-mode', m === 'plugins');
    if (m !== 'ide') main.classList.remove('chat-folded');   // 折叠只属于 IDE
  }
  if (m === 'ide') ideChatRestoreFold();
  const panel = $('#ide-panel');
  if (panel) panel.classList.toggle('hidden', m !== 'ide');
  // IDE 模式下侧栏宽度不做动画：Monaco 每帧 resize 都会重排，180ms 动画 = 明显卡顿
  const appEl = $('#app');
  if (appEl) appEl.classList.toggle('mode-ide', m === 'ide');
  const hp = $('#hall-panel');
  if (hp) hp.classList.toggle('hidden', m !== 'hall');
  const wp = $('#work-panel');
  if (wp) wp.classList.toggle('hidden', m !== 'work');
  const pp = $('#plugins-panel');
  if (pp) pp.classList.toggle('hidden', m !== 'plugins');
  // 从大厅/工作台/插件回到对话页：还原刚才记住的阅读位置（生成中不还原，交给自动跟随）
  const backToChat = (m === 'solo' || m === 'ide') && nonChatMode(prevMode);
  const streaming = typeof isStreaming === 'function' && isStreaming();
  if (chatEl && backToChat && !streaming && typeof window.__gmChatScrollY === 'number') {
    const y = window.__gmChatScrollY;
    requestAnimationFrame(() => { try { chatEl.scrollTop = y; } catch (e) { /* 忽略 */ } });
  }
  $$('#mode-switch .ms-btn').forEach((b) => {
    const on = b.dataset.mode === m;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;          // roving tabindex：Tab 只停当前模式
  });
  const pb = $('#btn-plugins');
  if (pb) pb.classList.toggle('active', m === 'plugins');
  if (m === 'ide') {
    const startIde = () => { ideInitOnce(); ideAutoCollapseOnEnter(); loadIdeTree(); ideWatchStart(); };
    // xterm 内核按需加载：必须在 Monaco 的 AMD loader 之前执行，
    // 否则 xterm / addon-fit 的 UMD 会被当成 AMD 模块注册，拿不到 window.Terminal。
    if (typeof window.Terminal !== 'function' && typeof window.gmLoadGroup === 'function') {
      window.gmLoadGroup('xterm').then(startIde).catch((e) => {
        console.warn('[终端] xterm 加载失败', e);
        startIde();
      });
    } else {
      startIde();
    }
  }
  else { ideWatchStop(); }
  if (m === 'hall') {
    if (typeof hallEnterMode === 'function') hallEnterMode();
  } else if (typeof hallLeaveMode === 'function') {
    hallLeaveMode();                   // 离开大厅：把挂在 <body> 上的浮层（大图）收掉
  }
  if (m === 'work') {
    // core.js 是本组第一个脚本，先于 templates.js 等执行；必须等整组加载完再 enter，
    // 否则 workBind 里引用后续文件的函数会抛 ReferenceError，视图切换全部失效。
    const enterWork = () => {
      if (state.uiMode === 'work' && typeof workEnterMode === 'function') workEnterMode();
    };
    if (typeof window.gmLoadGroup === 'function') {
      window.gmLoadGroup('work').then(enterWork).catch((e) => {
        console.warn('[工作台] 脚本加载失败', e);
        enterWork();
      });
    } else {
      enterWork();
    }
  } else if (typeof workLeaveMode === 'function') {
    workLeaveMode();
  }
  if (m === 'plugins') {
    if (typeof marketEnter === 'function') marketEnter();
    else if (typeof window.gmLoadGroup === 'function') {
      window.gmLoadGroup('plugins').then(() => {
        if (state.uiMode === 'plugins' && typeof marketEnter === 'function') marketEnter();
      }).catch((e) => console.warn('[插件] 脚本加载失败', e));
    }
  }
  // 会话列表按模式过滤：进/出剧场时立刻换一份列表
  if (typeof renderSessions === 'function' && state.sessions && state.sessions.sessions) renderSessions();
  // 模式切换会显示 / 隐藏输入区：同步「回到底部」与 Toast 的避让高度
  if (typeof positionToBottomBtn === 'function') positionToBottomBtn();
}
/* ---------- 编辑器优先：折叠 / 展开右侧 AI 对话 ----------
   实测 1410px 视口下编辑器只有 538px（38%），对话列 518px。折叠后对话列只留
   44px 展开按钮，编辑器拿回一半以上宽度；状态记在 localStorage，切模式不丢。 */
const IDE_CHAT_FOLD_KEY = 'gm.ide.chatFold';
function ideChatFolded() {
  const main = $('#main');
  return !!(main && main.classList.contains('chat-folded'));
}
function ideChatSetFold(on, persist) {
  const main = $('#main');
  if (!main) return;
  main.classList.toggle('chat-folded', !!on);
  const btn = $('#ide-chat-fold');
  if (btn) {
    btn.classList.toggle('on', !!on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = (on ? '展开 AI 对话' : '折叠 AI 对话') + '（Ctrl+Alt+J）';
  }
  if (persist !== false) {
    try { localStorage.setItem(IDE_CHAT_FOLD_KEY, on ? '1' : '0'); } catch (e) { /* 忽略 */ }
  }
  if (typeof ideLayoutEditors === 'function') ideLayoutEditors();
  if (typeof positionToBottomBtn === 'function') positionToBottomBtn();
}
function ideChatToggleFold() {
  ideChatSetFold(!ideChatFolded());
}
function ideChatRestoreFold() {
  let v = null;
  try { v = localStorage.getItem(IDE_CHAT_FOLD_KEY); } catch (e) { v = null; }
  // 首次进入：窄窗默认收起，宽窗默认展开；之后记住用户的选择
  ideChatSetFold(v === null ? window.innerWidth < 1300 : v === '1', false);
}
// IDE 首次进入时初始化：装载本地 Monaco，并做一次性绑定
let ideInited = false;
// 主题在 light / dark 间切换时，Seti 图标要换成对应的一套颜色（VS Code 也是两套）。
let ideThemeIconObs = null;
function ideRefreshThemeIcons() {
  // 只换图标，不重建整棵树：renderIdeTree 会把展开状态全部收起来
  const tree = $('#ide-tree');
  if (tree) {
    $$('#ide-tree .ide-row').forEach((row) => {
      const nm = row.querySelector('.ide-name');
      const old = row.querySelector('.ide-ico');
      if (!nm || !old) return;
      row.replaceChild(ideIcoEl(nm.textContent, row.dataset.dir === '1'), old);
    });
  }
  if (typeof renderIdeTabs === 'function') renderIdeTabs();
}
function ideWatchThemeIcons() {
  if (ideThemeIconObs || !window.MutationObserver) return;
  ideThemeIconObs = new MutationObserver(() => {
    try { ideRefreshThemeIcons(); } catch (e) { /* 忽略 */ }
  });
  ideThemeIconObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme-mode'] });
}
/* 顶部提示条：只在第一次进 IDE 时出现，点 ✕ 后记住，不再打扰。
   常驻说明条是"网页横幅"而不是 IDE 的观感来源，所以默认不再一直挂在那儿。 */
const IDE_NOTICE_KEY = 'ide_notice_seen_v1';
function ideInitNotice() {
  const box = $('#ide-notice');
  if (!box) return;
  let seen = false;
  try { seen = localStorage.getItem(IDE_NOTICE_KEY) === '1'; } catch (e) { seen = false; }
  if (seen) box.classList.add('hidden');
  const x = $('#ide-notice-close');
  if (x) {
    x.onclick = () => {
      box.classList.add('hidden');
      try { localStorage.setItem(IDE_NOTICE_KEY, '1'); } catch (e) { /* 存不了就下次再提醒 */ }
    };
  }
  ideRenderWelcome();
}
/* 改键后的键位展示：工具栏按钮带 data-hk / data-tip，统一从 HK_DEFS 当前绑定取文案 */
function ideHkText(id) {
  if (!id || typeof hkLabelList !== 'function') return '';
  try {
    const labels = hkLabelList(id);
    if (!Array.isArray(labels) || !labels.length) return '未绑定';
    const ua = (typeof navigator !== 'undefined' && (navigator.platform || navigator.userAgent)) || '';
    const mac = /Mac|iPhone|iPad/i.test(String(ua));
    if (mac) return labels.find((t) => /⌘|Cmd|Meta/.test(t)) || labels[0];
    return labels.find((t) => !/^(Cmd|Meta)/.test(t)) || labels[0];
  } catch (e) { return ''; }
}
function ideSyncKeyHints() {
  $$('#ide-panel [data-hk]').forEach((el) => {
    const tip = el.dataset.tip || String(el.title || '').replace(/（[^）]*）\s*$/, '');
    const label = ideHkText(el.dataset.hk);
    if (!label) return;
    el.title = tip + '（' + label + '）';
    if (!el.getAttribute('aria-label')) el.setAttribute('aria-label', el.title);
  });
}
function ideInitOnce() {
  if (ideInited) return;
  ideInited = true;
  if (typeof ideTermInitOnce === 'function') ideTermInitOnce();
  if (window.GMIDE && GMIDE.tasks) {
    GMIDE.tasks.bindUi();
    GMIDE.tasks.onChange = ideUpdateStatus;
  }
  ideSyncKeyHints();
  if (typeof ideAiDraftBindUI === 'function') ideAiDraftBindUI();
  // P5：草稿/崩溃恢复初始化（要在 loadMonaco 恢复标签页之前读取上次 cleanExit）
  if (typeof ideRecoveryInit === 'function') ideRecoveryInit();
  setTimeout(() => {
    try { if (typeof ideReviewRestoreSnapshot === 'function') ideReviewRestoreSnapshot(); } catch (e) { /* 忽略 */ }
  }, 0);
  if (window.GMIDE && GMIDE.workspace && typeof GMIDE.workspace.applyConfigDefaults === 'function') {
    GMIDE.workspace.applyConfigDefaults(state.config || {});
  }
  const wsSnap = (window.GMIDE && GMIDE.workspace) ? GMIDE.workspace.get() : null;
  state.ideSide = (wsSnap && wsSnap.sidebar.active) || 'explorer';
  state.ideSideHidden = wsSnap ? !!wsSnap.sidebar.collapsed
    : !!(state.config && state.config.ide_side_collapsed);   // 恢复上次的收起状态（v1 快照优先）
  if (wsSnap && wsSnap.sidebar.width) {
    try { document.documentElement.style.setProperty('--ide-side-w', wsSnap.sidebar.width + 'px'); } catch (e) { /* 忽略 */ }
  }
  ideSyncSideUI();
  ideBindAutoCollapse();              // 窄屏自动收起资源管理器（窗口宽度监听）
  if (typeof ideTreeBindUI === 'function') ideTreeBindUI();
  ideTabsBind();                      // 顶部标签页：右键菜单 / 滚轮 / 快捷键
  if (typeof ideLayoutInit === 'function') ideLayoutInit(); // 通用 Grid 编辑组布局与组标题栏
  ideSplitBind();                     // 分屏：关闭按钮 / 拖拽分隔条
  if (typeof ideSearchBindUI === 'function') ideSearchBindUI();
  ideWatchThemeIcons();               // light / dark 切换时重画文件图标
  ideWatchGitFocus();                 // 窗口重新聚焦时补拉 git 装饰
  ideIntelBindUI();
  const toolsRefresh = $('#ide-tools-refresh');
  if (toolsRefresh) toolsRefresh.onclick = () => ideToolsRefresh(true);
  const hudBtn = $('#ide-status-hud');
  if (hudBtn) hudBtn.onclick = () => { if (typeof ideHudToggle === 'function') ideHudToggle(); };
  const gPal = $('#ide-guide-palette');
  if (gPal) gPal.onclick = () => { if (typeof ideGuideDismiss === 'function') ideGuideDismiss(); idePaletteOpen('cmd'); };
  const gHud = $('#ide-guide-hud');
  if (gHud) gHud.onclick = () => { if (typeof ideGuideDismiss === 'function') ideGuideDismiss(); if (typeof ideHudToggle === 'function') ideHudToggle(true); };
  const gClose = $('#ide-guide-close');
  if (gClose) gClose.onclick = () => { if (typeof ideGuideDismiss === 'function') ideGuideDismiss(); };
  setTimeout(() => { try { if (typeof ideGuideMaybeShow === 'function') ideGuideMaybeShow(); } catch (e) { /* 引导失败不影响 IDE */ } }, 0);
  // 预览 / 导出宿主（P1 统一模块）绑定与桥接
  if (window.GMIDE && GMIDE.preview && typeof GMIDE.preview.bindUi === 'function') GMIDE.preview.bindUi();
  // 内置 textarea 回退编辑器：没有 Monaco 时也要能标记未保存
  const fallbackText = $('#ide-text');
  if (fallbackText) {
    fallbackText.addEventListener('input', () => {
      if (!state.ideOpen) return;
      ideSetDirty(state.ideOpen, true);
      if (typeof ideDraftSchedule === 'function') ideDraftSchedule(state.ideOpen);
      ideAutosaveSchedule();
      if (state.idePreviewTab && state.idePreviewTab === state.ideOpen) idePinTab(state.ideOpen);
    });
  }
  // 关窗 / 刷新保护：有未保存文件时让浏览器 / Electron 弹确认
  window.addEventListener('beforeunload', (e) => {
    const dirty = Object.values(state.ideDirtyMap || {}).some(Boolean);
    if (!dirty) return;
    e.preventDefault();
    e.returnValue = '';
  });
  const texBtn = $('#ide-run-btn');
  if (texBtn) texBtn.onclick = () => ideRunCurrent();
  loadMonaco().then((m) => {
    const ed = $('#ide-editor');
    if (ed && typeof gmSkeletonClear === 'function') gmSkeletonClear(ed);
    if (!m) return;                 // Monaco 加载失败则继续用内置 textarea，功能不受影响
    state.ideMonaco = m;
    ideRegisterLatexLanguage(m);     // 必须在建 model 之前：否则 tex 会先被当成 plaintext
    ideApplyEditorKeybindings();     // 用户改过的编辑器快捷键（没改过则一条都不下发）
    ideEnsureEditor(m, 'left');
    // 用户已经切到浏览器 / 其它富视图时不要被 Monaco 加载回调抢回编辑器
    if (ideGroup().view !== 'editor') { ideUpdateStatus(); return; }
    if (state.ideOpen) ideActivate(state.ideOpen);
    else ideShowView('editor');
    ideUpdateStatus();
    // 工作区快照 v1：首次进入 IDE 时恢复分屏 / 标签 / 预览
    if (typeof ideRestoreWorkspaceTabs === 'function' && !ideRestoreWorkspaceTabs.done) {
      ideRestoreWorkspaceTabs.done = true;
      setTimeout(() => { try { ideRestoreWorkspaceTabs(); } catch (e) { /* 恢复失败保持默认布局 */ } }, 0);
    }
  });
}
let monacoLoading = null;
// 本地内置的 Monaco（离线可用）。注入时机放在 window.onload 之后，
// 避免它的 AMD loader 抢先定义 define，导致 echarts / vis-network 等 UMD 库注册成 AMD 模块而不挂全局变量。
function loadMonaco() {
  if (monacoLoading) return monacoLoading;
  monacoLoading = new Promise((resolve) => {
    const register = (m) => {
      if (!m || !m.editor || typeof m.editor.defineTheme !== 'function' || ideMonacoThemesReady) return;
      const t = (dark) => ({ base: dark ? 'vs-dark' : 'vs', inherit: true, rules: [], colors: { 'editor.background': dark ? '#141519' : '#ffffff', 'editor.foreground': dark ? '#eef0f4' : '#0f1115', 'editorLineNumber.foreground': dark ? '#8b93a3' : '#666e7b', 'editorWidget.background': dark ? '#1b1d22' : '#ffffff', 'editorWidget.border': dark ? 'rgba(255, 255, 255, .10)' : 'rgba(15, 23, 42, .10)' } });
      try { m.editor.defineTheme('gm-light', t(false)); m.editor.defineTheme('gm-dark', t(true)); ideMonacoThemesReady = true; } catch (e) { /* 回退内置主题 */ }
    };
    if (window.monaco) { register(window.monaco); return resolve(window.monaco); }
    const boot = () => {
      const s = document.createElement('script');
      s.src = typeof window.__gmAssetUrl === 'function'
        ? window.__gmAssetUrl('/static/vendor/monaco/vs/loader.js')
        : '/static/vendor/monaco/vs/loader.js';
      s.onload = () => {
        if (!window.require) return resolve(null);
        const base = location.origin + '/static/vendor/monaco/';
        window.MonacoEnvironment = {
          getWorker() {
            const body = "self.MonacoEnvironment={baseUrl:'" + base + "'};" +
              "importScripts('" + base + "vs/base/worker/workerMain.js');";
            return new Worker(URL.createObjectURL(new Blob([body], { type: 'text/javascript' })));
          },
        };
        window.require.config({ paths: { vs: '/static/vendor/monaco/vs' } });
        window.require(['vs/editor/editor.main'], () => { register(window.monaco); resolve(window.monaco); }, () => resolve(null));
      };
      s.onerror = () => resolve(null);
      document.head.appendChild(s);
    };
    if (document.readyState === 'complete') boot();
    else window.addEventListener('load', boot, { once: true });
  });
  return monacoLoading;
}
// 按扩展名推断 Monaco 语言
const IDE_LANGS = {
  py: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', json: 'json', html: 'html', htm: 'html', vue: 'html',
  css: 'css', scss: 'scss', less: 'less', md: 'markdown', markdown: 'markdown',
  sh: 'shell', bash: 'shell', zsh: 'shell', ps1: 'powershell', bat: 'bat', cmd: 'bat',
  yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini', xml: 'xml', java: 'java',
  // C / C++ 共用 Monaco 的 cpp 语言（它的注册扩展名就包含 .c / .h）
  c: 'cpp', h: 'cpp', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hxx: 'cpp',
  cs: 'csharp', go: 'go', rs: 'rust', php: 'php', rb: 'ruby', sql: 'sql', lua: 'lua', txt: 'plaintext',
  // LaTeX：内置 Monaco 没打包 latex，语法在 ideRegisterLatexLanguage 里自己注册
  tex: 'latex', sty: 'latex', cls: 'latex', bib: 'latex',
};
function ideLangOf(rel) {
  const name = (rel || '').split('/').pop() || '';
  const ext = name.indexOf('.') >= 0 ? name.split('.').pop().toLowerCase() : '';
  return IDE_LANGS[ext] || 'plaintext';
}
/* LaTeX 语法高亮：内置 Monaco 没打包 latex，这里注册一份够用的（命令 / 环境 / 注释 / 数学）。
   和 VS Code 内置 latex 扩展同级——只负责着色与括号配对，编译另走 /api/ide/tex/build。 */
function ideRegisterLatexLanguage(M) {
  if (!M || !M.languages || M.__gmLatexRegistered) return;
  M.__gmLatexRegistered = true;
  M.languages.register({ id: 'latex', extensions: ['.tex', '.sty', '.cls', '.bib'] });
  M.languages.setLanguageConfiguration('latex', {
    comments: { lineComment: '%' }, brackets: [['{', '}'], ['[', ']'], ['(', ')']], autoClosingPairs: [
      { open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' }, { open: '$', close: '$' }, ],
    surroundingPairs: [{ open: '{', close: '}' }, { open: '[', close: ']' }],
  });
  M.languages.setMonarchTokensProvider('latex', {
    defaultToken: '', tokenPostfix: '.tex', tokenizer: {
      root: [[/%.*$/, 'comment'], [/\\(?:begin|end)\s*\{[^}]*\}/, 'keyword.control'],
        [/\\(?:documentclass|usepackage|input|include|bibliography|bibliographystyle|label|ref|eqref|cite|item|chapter|section|subsection|subsubsection|paragraph|textbf|textit|emph)\b/, 'keyword'],
        [/\\[a-zA-Z@]+\*?/, 'type'], [/\$\$/, { token: 'string', next: '@displaymath' }],
        [/\$/, { token: 'string', next: '@inlinemath' }], [/\\\[/, { token: 'string', next: '@bracketmath' }],
        [/\\\(/, { token: 'string', next: '@parenmath' }], [/[{}]/, '@brackets'], [/[\[\]()]/, '@brackets'],
        [/\d+(?:\.\d+)?/, 'number'], [/[&~^_]/, 'operator'], ], inlinemath: [[/[^$]+/, 'string'],
        [/\$/, { token: 'string', next: '@pop' }], ], displaymath: [[/[^$]+/, 'string'],
        [/\$\$/, { token: 'string', next: '@pop' }], ], bracketmath: [[/[^\]]+/, 'string'],
        [/\\\]/, { token: 'string', next: '@pop' }], ], parenmath: [[/[^)]+/, 'string'],
        [/\\\)/, { token: 'string', next: '@pop' }], ],
    },
  });
}
// 可在 IDE 里预览的图片类型（SVG 仍按文本编辑）
const IDE_IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif'];
function ideIsImage(rel) {
  const name = (rel || '').split('/').pop() || '';
  const ext = name.indexOf('.') >= 0 ? name.split('.').pop().toLowerCase() : '';
  return IDE_IMAGE_EXTS.indexOf(ext) >= 0;
}
// PDF / Word / PPT 走沉浸式阅读器，不在 Monaco 里打开
function ideIsPdf(rel) {
  const name = (rel || '').split('/').pop() || '';
  const ext = name.indexOf('.') >= 0 ? name.split('.').pop().toLowerCase() : '';
  return ext === 'pdf' || ext === 'docx' || ext === 'pptx';
}
// 编辑区视图切换：Monaco / 纯文本兜底 / 图片预览 / diff / Git diff（每个分组各自一套状态）
const IDE_VIEW_NODES = {
  fallback: '#ide-fallback', image: '#ide-image', preview: '#ide-preview', diff: '#ide-diff',
};
/* 把单例富视图搬到当前分组：原分组若正在显示同一视图，回退到编辑器 */
function ideAdoptRichNode(kind) {
  const g = ideGroup();
  const wrap = ideGroupWrap(g.id);
  if (!wrap) return null;
  if (kind === 'diff') {
    if (typeof rcEnsureGroupDom === 'function') rcEnsureGroupDom(g.id);
    return wrap.querySelector('.ide-diff');
  }
  if (kind === 'preview') {
    if (g.id === 'right' && window.GMIDE && GMIDE.preview && typeof GMIDE.preview.ensureGroupDom === 'function') {
      try { GMIDE.preview.ensureGroupDom('right'); } catch (e) { /* 忽略 */ }
    }
    return wrap.querySelector('.ide-preview');
  }
  const sel = IDE_VIEW_NODES[kind];
  const el = sel ? document.querySelector(sel) : null;
  if (!el) return null;
  const prev = ideGroupOfWrap(el.parentElement);
  if (prev && prev.id !== g.id) {
    if (prev.view === kind) {
      prev.view = 'editor';
      ideApplyGroupView(prev.id);
    }
  }
  if (el.parentElement !== wrap) wrap.appendChild(el);
  return el;
}
/* 按分组自身的 view 状态恢复容器里的显隐（不碰其它分组） */
function ideApplyGroupView(gid) {
  const g = ideGroup(gid);
  const wrap = ideGroupWrap(g.id);
  if (!wrap) return;
  const kind = g.view || 'editor';
  Object.keys(IDE_VIEW_NODES).forEach((k) => {
    if (k === 'diff') {
      if (typeof rcEnsureGroupDom === 'function') rcEnsureGroupDom(g.id);
      const d = wrap.querySelector('.ide-diff');
      if (d) d.classList.toggle('hidden', kind !== 'diff');
      return;
    }
    if (k === 'preview') {
      if (g.id === 'right' && window.GMIDE && GMIDE.preview && typeof GMIDE.preview.ensureGroupDom === 'function') {
        try { GMIDE.preview.ensureGroupDom('right'); } catch (e) { /* 忽略 */ }
      }
      const pv = wrap.querySelector('.ide-preview');
      if (pv) pv.classList.toggle('hidden', kind !== 'preview');
      return;
    }
    const el = document.querySelector(IDE_VIEW_NODES[k]);
    if (!el || el.parentElement !== wrap) return;
    el.classList.toggle('hidden', k !== kind);
  });
  const host = wrap.querySelector('.ide-editor-area');
  if (host) host.classList.toggle('hidden', kind !== 'editor');
  if (typeof ideBrowserSyncBounds === 'function') ideBrowserSyncBounds();
  if (typeof ideSyncSurface === 'function') ideSyncSurface();
}
function ideShowView(kind) {
  const g = ideGroup();
  g.view = kind;
  // 预览标签保留在标签栏，但内容让位给独占视图（vs Code 的预览标签也能随时切回）
  if (kind !== 'editor' && g.mdActive && typeof ideMdHideContent === 'function') ideMdHideContent(g.id);
  if (kind !== 'editor') ideAdoptRichNode(kind);
  ideApplyGroupView(g.id);
  ideWelcomeVisible(kind === 'editor' && !g.open);
  if (typeof ideBrowserSyncBounds === 'function') ideBrowserSyncBounds();
  if (window.GMIDE && GMIDE.preview && typeof GMIDE.preview.onViewChange === 'function') {
    GMIDE.preview.onViewChange(g.id, kind);
  }
}
/* ---------- 打开文件的即时反馈 ----------
   点击后先出标签 + 编辑区骨架，不等磁盘 / 接口返回；请求序号变化时由新请求接管。
   读取失败时错误占位保留在编辑区（带重试 / 关闭），不会卡住加载标签。 */
function ideLoadingBoxReset(box) {
  if (!box) return;
  box.classList.remove('error');
  box.dataset.failRel = '';
  const retry = document.getElementById('ide-loading-retry');
  const close = document.getElementById('ide-loading-close');
  if (retry) retry.classList.add('hidden');
  if (close) close.classList.add('hidden');
}
function ideLoadingShow(gid, rel) {
  const g = ideGroup(gid);
  const wrap = ideGroupWrap(g.id);
  const box = document.getElementById('ide-loading');
  if (!g || !wrap || !box) return;
  g.loadingRel = rel || '';
  if (box.parentElement !== wrap) wrap.appendChild(box);
  ideLoadingBoxReset(box);
  const t = document.getElementById('ide-loading-text');
  if (t) t.textContent = '正在打开 ' + String(rel || '').split('/').pop() + '…';
  box.classList.remove('hidden');
  renderIdeTabs();
}
function ideLoadingHide(gid, rel, quiet) {
  const g = ideGroup(gid);
  if (!g) return;
  // 更新的请求已经接管：旧请求的 finally 不能把新遮罩关掉
  if (rel && g.loadingRel && g.loadingRel !== rel) return;
  g.loadingRel = '';
  const box = document.getElementById('ide-loading');
  const wrap = ideGroupWrap(g.id);
  if (box && wrap && box.parentElement === wrap) {
    box.classList.add('hidden');
    if (!box.dataset.failRel) ideLoadingBoxReset(box);
  }
  // 成功打开时紧随其后的 ideActivate 会刷新标签栏，这里不再重建一次。
  if (!quiet) renderIdeTabs();
}
function ideOpenFailureHide(gid) {
  const g = ideGroup(gid);
  const wrap = g ? ideGroupWrap(g.id) : null;
  const box = document.getElementById('ide-loading');
  if (!g || !box) return;
  if (wrap && box.parentElement === wrap) {
    box.classList.add('hidden');
    ideLoadingBoxReset(box);
  }
}
function ideOpenFailure(gid, rel, msg) {
  const g = ideGroup(gid);
  const wrap = g ? ideGroupWrap(g.id) : null;
  const box = document.getElementById('ide-loading');
  if (!g || !wrap || !box) return;
  if (box.parentElement !== wrap) wrap.appendChild(box);
  ideLoadingBoxReset(box);
  box.classList.add('error');
  box.dataset.failRel = rel || '';
  box.classList.remove('hidden');
  const t = document.getElementById('ide-loading-text');
  if (t) t.textContent = '打开失败：' + (msg || '未知错误');
  const retry = document.getElementById('ide-loading-retry');
  const close = document.getElementById('ide-loading-close');
  if (retry) {
    retry.classList.remove('hidden');
    retry.onclick = () => {
      ideOpenFailureHide(gid);
      openIdeFile(rel, { pin: true });
    };
  }
  if (close) {
    close.classList.remove('hidden');
    close.onclick = () => ideOpenFailureHide(gid);
  }
}
/* ---------- 欢迎页 / 最近打开 ---------- */
const IDE_RECENT_KEY = 'ide_recent_v1';
function ideRecentList() {
  if (window.GMIDE && GMIDE.workspace && typeof GMIDE.workspace.recent === 'function') {
    return GMIDE.workspace.recent();
  }
  try {
    const v = JSON.parse(localStorage.getItem(IDE_RECENT_KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch (e) { return []; }
}
function ideWelcomeVisible(on) {
  const w = $('#ide-welcome');
  if (!w) return;
  const multi = typeof ideLayoutLeafIds === 'function' && ideLayoutLeafIds().length > 1;
  if (on && multi) {
    // 分屏后空分组改用各自的「空编辑组」占位，不再把整页欢迎页搬来搬去
    w.classList.add('hidden');
    if (typeof ideLayoutSyncEmpty === 'function') ideLayoutSyncEmpty();
    return;
  }
  if (on) {
    if (typeof ideRenderWelcome === 'function') ideRenderWelcome();
    const wrap = ideActiveWrap();
    const prev = ideGroupOfWrap(w.parentElement);
    if (wrap && w.parentElement !== wrap) wrap.appendChild(w);
    if (prev && prev.id !== state.ideActiveGroup && prev.view === 'welcome') {
      prev.view = 'editor';
      ideApplyGroupView(prev.id);
    }
    w.classList.remove('hidden');
  } else {
    w.classList.add('hidden');
  }
  if (typeof ideLayoutSyncEmpty === 'function') ideLayoutSyncEmpty();
}
function ideRenderWelcome() {
  const box = $('#ide-welcome-recent');
  if (!box) return;
  const list = ideRecentList();
  if (!list.length) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="ide-welcome-h">最近打开</div>' +
    list.map((p) => '<button type="button" class="ide-welcome-recent-item" data-path="' +
      escapeHtml(p) + '">' + escapeHtml(p) + '</button>').join('');
  $$('#ide-welcome-recent .ide-welcome-recent-item').forEach((el) => {
    el.onclick = () => openIdeFile(el.dataset.path);
  });
}
function idePushRecent(rel) {
  const prev = ideRecentList();
  if (prev[0] === rel) return;
  const list = prev.filter((x) => x !== rel);
  list.unshift(rel);
  const next = list.slice(0, 8);
  if (window.GMIDE && GMIDE.workspace && typeof GMIDE.workspace.setRecent === 'function') {
    GMIDE.workspace.setRecent(next);
  } else {
    try { localStorage.setItem(IDE_RECENT_KEY, JSON.stringify(next)); } catch (e) { /* 忽略 */ }
  }
  const w = $('#ide-welcome');
  if (w && !w.classList.contains('hidden')) ideRenderWelcome();
}
/* ---------------- P5：未保存草稿备份 / 崩溃恢复 / 工作区恢复提示 ---------------- */
const ideDraftTimers = new Map();
let ideRecoveryRows = [];
let ideRecoveryWasCrash = false;
var ideRecoveryHoldTabs = false;
let ideRecoveryInited = false;
const ideRecoveryStats = { lastRestoreMs: null, restoreCount: 0, retryCount: 0, lastError: '' };
function ideDraftSnapshotOf(rel) {
  const model = state.ideModels && state.ideModels[rel];
  let text = '';
  if (model && typeof model.getValue === 'function') text = model.getValue();
  else if (state.ideOpen === rel) {
    const t = document.getElementById('ide-text');
    if (t) text = t.value || '';
  }
  const cache = (state.ideCache && state.ideCache[rel]) || {};
  const s = (typeof curSession === 'function') ? curSession() : null;
  return {
    rel: rel,
    text: String(text == null ? '' : text),
    sid: String(state.sessions && state.sessions.current || ''),
    sandbox: String((s && s.sandbox) || ''),
    baseMtime: Number(cache.mtime) || 0,
    ts: Date.now(),
  };
}
function ideDraftCtx() {
  const s = (typeof curSession === 'function') ? curSession() : null;
  return { sid: String(state.sessions && state.sessions.current || ''), sandbox: String((s && s.sandbox) || '') };
}
function ideDraftSaveNow(rel) {
  if (!rel || !window.GMIDE || !GMIDE.workspace) return;
  const c = ideDraftCtx();
  if (state.ideDirtyMap && state.ideDirtyMap[rel]) {
    // 超长草稿也落盘（工作区会截断到上限并标记 truncated，恢复条会明确提示），避免整份丢失。
    const d = ideDraftSnapshotOf(rel);
    GMIDE.workspace.upsertDraft(d);
  } else {
    GMIDE.workspace.removeDraft(rel, c.sid, c.sandbox);
  }
}
function ideDraftSchedule(rel) {
  if (!rel) return;
  const old = ideDraftTimers.get(rel);
  if (old) clearTimeout(old);
  const timer = setTimeout(() => {
    ideDraftTimers.delete(rel);
    ideDraftSaveNow(rel);
  }, 700);
  ideDraftTimers.set(rel, timer);
}
function ideDraftClear(rel) {
  if (!rel) return;
  const t = ideDraftTimers.get(rel);
  if (t) { clearTimeout(t); ideDraftTimers.delete(rel); }
  if (!window.GMIDE || !GMIDE.workspace) return;
  const c = ideDraftCtx();
  GMIDE.workspace.removeDraft(rel, c.sid, c.sandbox);
}
function ideDraftFlush() {
  ideDraftTimers.forEach((t) => clearTimeout(t));
  ideDraftTimers.clear();
  if (!window.GMIDE || !GMIDE.workspace) return;
  const dirty = Object.keys(state.ideDirtyMap || {}).filter((rel) => state.ideDirtyMap[rel]);
  dirty.forEach((rel) => ideDraftSaveNow(rel));
}
function ideRecoveryRender() {
  const box = document.getElementById('ide-recovery');
  if (!box) return;
  const rows = ideRecoveryRows.slice();
  const crashed = ideRecoveryWasCrash;
  if (!rows.length && !crashed) { box.classList.add('hidden'); box.textContent = ''; return; }
  box.classList.remove('hidden');
  box.textContent = '';
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', '草稿恢复');
  const el = (tag, attrs, kids) => GMIDE.dom.el(tag, attrs, kids);
  const subText = crashed
    ? '检测到上次异常退出。可以恢复上次工作区与草稿，或从默认布局开始；文件未保存前不会写盘。'
    : '选择「恢复草稿」把内容放回编辑器（不会自动写盘）、「另存副本」保留磁盘版本，或「丢弃」。';
  const headKids = [
    el('span', { class: 'ide-recovery-title', text: crashed ? '上次没有正常关闭 IDE' : ('发现 ' + rows.length + ' 个未保存草稿') }),
    el('span', { class: 'ide-recovery-sub', text: subText }),
  ];
  if (crashed) {
    headKids.push(el('span', { class: 'ide-recovery-actions' }, [
      el('button', { type: 'button', class: 'ide-btn primary', dataset: { rc: 'workspace' }, text: '恢复上次工作区', onclick: () => ideRecoveryRestoreWorkspace() }),
      el('button', { type: 'button', class: 'ide-btn', dataset: { rc: 'default' }, text: '使用默认布局', onclick: () => ideRecoveryUseDefaultLayout() }),
    ]));
  }
  box.appendChild(el('div', { class: 'ide-recovery-head' }, headKids));
  rows.forEach((row) => {
    let stText = row.status === 'changed' ? '磁盘已被外部修改'
      : (row.status === 'missing' ? '文件不存在（恢复会重新创建）'
        : (row.status === 'unknown' ? '无法读取磁盘状态（恢复不会自动写盘）' : '磁盘未变（草稿早于当前磁盘内容）'));
    if (row.integrity === 'mismatch') stText = '草稿校验异常（内容可能损坏，仍可恢复）';
    else if (row.truncated) stText = '草稿过长已截断，仅保留前 400KB（未写盘）';
    const stClass = 'ide-recovery-state' + ((row.status === 'changed' || row.integrity === 'mismatch') ? ' changed'
      : ((row.status === 'missing' || row.status === 'unknown') ? ' missing' : ''));
    const btn = (label, act, primary) => el('button', {
      type: 'button', class: 'ide-btn' + (primary ? ' primary' : ''), dataset: { rr: act }, text: label,
      onclick: () => {
        if (act === 'restore') ideRecoveryRestore(row.rel);
        else if (act === 'copy') ideRecoverySaveCopy(row.rel);
        else ideRecoveryDiscard(row.rel);
      },
    });
    box.appendChild(el('div', {
      class: 'ide-recovery-row',
      dataset: { rel: row.rel, status: row.status, integrity: row.integrity || 'ok', truncated: row.truncated ? '1' : '0' },
    }, [
      el('span', { class: 'ide-recovery-path', text: row.rel, title: row.rel }),
      el('span', { class: stClass, text: stText }),
      el('span', { class: 'ide-recovery-btns' }, [
        btn('恢复草稿', 'restore', row.status !== 'missing' && row.integrity !== 'mismatch' && !row.truncated),
        btn('另存副本', 'copy'), btn('丢弃', 'discard'),
      ]),
    ]));
  });
}
async function ideRecoveryCheck() {
  if (!window.GMIDE || !GMIDE.workspace) return;
  const { sid, sandbox } = ideDraftCtx();
  const all = GMIDE.workspace.drafts() || [];
  const drafts = all.filter((d) => d.sid === sid && d.sandbox === sandbox);
  const rows = [];
  for (const d of drafts) {
    let status = 'ok';
    let apiError = '';
    let skipRow = false;
    try {
      // 先用 exists（永远 200）判断缺失，避免对不存在的草稿文件发读取请求产生 400 噪声。
      const ex = await fetch('/api/sandbox/exists', {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ session_id: sid, path: d.rel }),
      }).then((res) => res.json()).catch(() => ({ ok: false }));
      if (ex && ex.ok && ex.exists === false) {
        status = 'missing';
      } else {
        const r = await api('/api/sandbox/file', { session_id: sid, path: d.rel });
        if (!r || !r.ok) {
          const msg = String((r && r.error) || '');
          // 只有明确的「不存在」才按缺失处理；网络/权限等异常标为 unknown，恢复时不自动写盘。
          status = /不存在|not found|enoent|no such|找不到/i.test(msg) ? 'missing' : 'unknown';
          apiError = msg;
        } else {
          const diskText = String(r.text || '');
          const mtime = Number(r.mtime) || 0;
          if (diskText === d.text && !d.truncated && d.integrity !== 'mismatch') {
            // 磁盘已经和草稿一致：草稿冗余，直接清掉
            try { GMIDE.workspace.removeDraft(d.rel, sid, sandbox); } catch (e) { /* 忽略 */ }
            skipRow = true;
          } else if (d.baseMtime > 0 && mtime > 0 && Number(d.baseMtime) !== mtime) {
            status = 'changed';
          }
        }
      }
    } catch (e) {
      const msg = String((e && e.message) || e);
      status = /不存在|not found|enoent|no such|找不到/i.test(msg) ? 'missing' : 'unknown';
      apiError = msg;
    }
    if (skipRow) continue;
    rows.push({
      rel: d.rel, text: d.text, baseMtime: d.baseMtime, ts: d.ts, sid: d.sid, sandbox: d.sandbox,
      status: status, apiError: apiError, integrity: d.integrity || 'ok', truncated: !!d.truncated, checksum: d.checksum || '',
    });
  }
  ideRecoveryRows = rows;
  ideRecoveryRender();
  return { rows: rows.length, crashed: ideRecoveryWasCrash };
}
async function ideRecoveryRestore(rel) {
  const row = ideRecoveryRows.find((r) => r.rel === rel);
  if (!row) return;
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const sid = String(state.sessions && state.sessions.current || '');
  let openRel = rel;
  if (row.status === 'missing') {
    let r = null;
    try { r = await api('/api/sandbox/save', { session_id: sid, path: rel, content: row.text }); }
    catch (e) { r = null; }
    if (!r || !r.ok) {
      ideRecoveryStats.lastError = String((r && r.error) || '写入失败');
      return toast('恢复草稿失败：' + ideRecoveryStats.lastError, 'error', {
        action: { label: '重试', run: () => { ideRecoveryStats.retryCount += 1; ideRecoveryRestore(rel); } },
      });
    }
    try { await loadIdeTree(); } catch (e) { /* 忽略 */ }
  }
  try { await openIdeFile(openRel, { pin: true }); } catch (e) { /* 下面检查模型 */ }
  let model = null;
  for (let i = 0; i < 120; i++) {
    if (state.ideOpen === openRel && state.ideModels[openRel]) { model = state.ideModels[openRel]; break; }
    await new Promise((x) => setTimeout(x, 30));
  }
  if (!model) {
    ideRecoveryStats.lastError = '无法打开 ' + rel;
    return toast('恢复草稿失败：无法打开 ' + rel, 'error', {
      action: { label: '重试', run: () => { ideRecoveryStats.retryCount += 1; ideRecoveryRestore(rel); } },
    });
  }
  try { model.setValue(row.text); } catch (e) { /* 忽略 */ }
  ideSetDirty(openRel, true);
  ideDraftSaveNow(openRel);
  ideRecoveryRows = ideRecoveryRows.filter((r) => r.rel !== rel);
  ideRecoveryRender();
  const ms = Math.round(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0);
  ideRecoveryStats.lastRestoreMs = ms;
  ideRecoveryStats.restoreCount += 1;
  ideRecoveryStats.lastError = '';
  window.ideLastRestoreMs = ms;
  if (window.GMIDE && GMIDE.probe) GMIDE.probe.mark('draft.restore', { rel: rel, ok: true, ms: ms });
  const warn = [];
  if (row.status === 'unknown') warn.push('磁盘状态未能确认，未自动写盘');
  if (row.truncated) warn.push('草稿过长已截断，只恢复前 400KB');
  if (row.integrity === 'mismatch') warn.push('草稿校验异常，请检查内容');
  const suffix = warn.length ? ('（' + warn.join('；') + '）') : '';
  if (row.status === 'missing') toast('已根据草稿重新创建 ' + rel + '（未保存，请检查后 Ctrl+S）' + suffix);
  else toast('已恢复草稿到编辑器：' + rel + '（未保存，请检查后 Ctrl+S）' + suffix);
}
async function ideRecoveryCopyPath(rel, sid) {
  const base = rel + '.recovered';
  for (let i = 0; i < 30; i += 1) {
    const p = i === 0 ? base : (rel + '.recovered-' + i);
    let exists = false;
    try { const r = await api('/api/sandbox/exists', { session_id: sid, path: p }); exists = !!(r && (r.exists || r.ok === true && r.exists)); } catch (e) { exists = false; }
    if (!exists) return p;
  }
  return rel + '.recovered-' + Date.now();
}
async function ideRecoverySaveCopy(rel) {
  const row = ideRecoveryRows.find((r) => r.rel === rel);
  if (!row) return;
  const sid = String(state.sessions && state.sessions.current || '');
  const target = await ideRecoveryCopyPath(rel, sid);
  let r = null;
  try { r = await api('/api/sandbox/save', { session_id: sid, path: target, content: row.text }); }
  catch (e) { r = null; }
  if (!r || !r.ok) {
    return toast('另存副本失败：' + ((r && r.error) || '写入失败'), 'error', {
      action: { label: '重试', run: () => { ideRecoveryStats.retryCount += 1; ideRecoverySaveCopy(rel); } },
    });
  }
  const c = ideDraftCtx();
  if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.removeDraft(rel, c.sid, c.sandbox);
  ideRecoveryRows = ideRecoveryRows.filter((x) => x.rel !== rel);
  ideRecoveryRender();
  try { await loadIdeTree(); } catch (e) { /* 忽略 */ }
  try { await openIdeFile(target, { pin: true }); } catch (e) { /* 忽略 */ }
  toast('已把草稿另存为副本：' + target);
}
async function ideRecoveryDiscard(rel) {
  const c = ideDraftCtx();
  if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.removeDraft(rel, c.sid, c.sandbox);
  const t = ideDraftTimers.get(rel);
  if (t) { clearTimeout(t); ideDraftTimers.delete(rel); }
  ideRecoveryRows = ideRecoveryRows.filter((r) => r.rel !== rel);
  ideRecoveryRender();
  if (state.ideDirtyMap && state.ideDirtyMap[rel]) {
    state.ideDirtyMap[rel] = false;
    try { await ideReloadFiles([rel], { force: true }); } catch (e) { /* 忽略 */ }
  }
  toast('已丢弃草稿：' + rel);
}
async function ideRecoveryRestoreWorkspace() {
  ideRecoveryHoldTabs = false;
  ideRecoveryWasCrash = false;
  ideRecoveryRender();
  if (window.GMIDE && GMIDE.tabs && typeof GMIDE.tabs.restoreWorkspace === 'function') {
    try { await GMIDE.tabs.restoreWorkspace(true); } catch (e) { /* 恢复失败保持默认布局 */ }
  }
  if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
  toast('已恢复上次工作区');
}
function ideRecoveryUseDefaultLayout() {
  ideRecoveryHoldTabs = false;
  ideRecoveryWasCrash = false;
  // 清空当前打开的标签 / 分屏 / 预览，恢复默认布局（草稿仍在快照与恢复条里，不会被丢弃）
  try { if (typeof resetIdeForSession === 'function') resetIdeForSession(); } catch (e) { /* 忽略 */ }
  if (window.GMIDE && GMIDE.workspace) {
    GMIDE.workspace.patch({
      split: {
        on: false, ratio: 0.5,
        left: { tabs: [], open: '', preview: '' }, right: { tabs: [], open: '', preview: '' },
      },
      preview: { md: { left: { rel: '', active: false }, right: { rel: '', active: false } }, browser: { rel: '', url: '' } },
    });
    GMIDE.workspace.flush();
  }
  ideRecoveryRender();
  toast('已从默认布局开始（草稿仍可从上方恢复）');
}
function ideRecoveryRefreshCrash() {
  if (!window.GMIDE || !GMIDE.workspace) return false;
  const rt = GMIDE.workspace.runtime();
  ideRecoveryWasCrash = rt.cleanExit === false;
  ideRecoveryHoldTabs = ideRecoveryWasCrash;
  ideRecoveryRender();
  return ideRecoveryWasCrash;
}
function ideRecoveryInit() {
  if (ideRecoveryInited) return;
  ideRecoveryInited = true;
  if (!window.GMIDE || !GMIDE.workspace) return;
  const rt = GMIDE.workspace.runtime();
  ideRecoveryWasCrash = rt.cleanExit === false;
  ideRecoveryHoldTabs = ideRecoveryWasCrash;
  GMIDE.workspace.setCleanExit(false, rt.lastRel || state.ideOpen || '');
  const flush = (final) => {
    try { ideDraftFlush(); } catch (e) { /* 忽略 */ }
    try { GMIDE.workspace.flush(); } catch (e) { /* 忽略 */ }
    if (final) {
      const hasDrafts = (GMIDE.workspace.drafts() || []).length > 0;
      try { GMIDE.workspace.setCleanExit(!hasDrafts, state.ideOpen || ''); } catch (e) { /* 忽略 */ }
    }
  };
  window.addEventListener('beforeunload', () => flush(true));
  window.addEventListener('pagehide', () => flush(true));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush(false);
  });
  setTimeout(() => { try { ideRecoveryCheck(); } catch (e) { /* 恢复检查失败不影响 IDE */ } }, 0);
}
GMIDE.recovery = {
  version: 'p5',
  check: ideRecoveryCheck,
  render: ideRecoveryRender,
  restore: ideRecoveryRestore,
  discard: ideRecoveryDiscard,
  saveCopy: ideRecoverySaveCopy,
  restoreWorkspace: ideRecoveryRestoreWorkspace,
  defaultLayout: ideRecoveryUseDefaultLayout,
  refreshCrashState: ideRecoveryRefreshCrash,
  rows: () => ideRecoveryRows.map((r) => Object.assign({}, r)),
  stats: () => Object.assign({}, ideRecoveryStats),
  draftFlush: ideDraftFlush,
  draftSaveNow: ideDraftSaveNow,
  draftSchedule: ideDraftSchedule,
  get holdTabs() { return ideRecoveryHoldTabs; },
  get crashed() { return ideRecoveryWasCrash; },
};

/* ---------------- 颜色装饰（CSS / HTML 里的色块 + 取色器） ----------------
   Monaco 的 defaultColorDecorators 走的是语言 worker 的正则扫描，只对「没有专属 worker」的
   语言生效；html / css / scss / less 都被各自的语言 worker 接管，而这份构建的 worker 没有
   实现 computeDefaultDocumentColors，所以这四个语言不显示色块（VS Code 由语言服务提供）。
   这里补一个正则版 provider：hex / rgb(a) / hsl(a) 都识别，点色块可打开 Monaco 取色器。 */
const IDE_COLOR_LANGS = ['html', 'css', 'scss', 'less'];
const IDE_COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\([^)]*\)|\bhsla?\([^)]*\)/g;
function ideHslToRgb(h, s, l) {
  if (!s) return { red: l, green: l, blue: l };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue = (t) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return { red: hue(h + 1 / 3), green: hue(h), blue: hue(h - 1 / 3) };
}
// 把 #rgb / #rgba / #rrggbb / #rrggbbaa / rgb(a)() / hsl(a)() 解析成 Monaco 的 Color 数值
//（red/green/blue/alpha 都是 0–1）。解析不了返回 null，交给调用方跳过。
function ideParseColorToken(raw) {
  const s = String(raw || '').trim();
  let m = /^#([0-9a-fA-F]{3,8})$/.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
    if (h.length === 6) h += 'ff';
    if (h.length !== 8) return null;
    return {
      red: parseInt(h.slice(0, 2), 16) / 255, green: parseInt(h.slice(2, 4), 16) / 255,
      blue: parseInt(h.slice(4, 6), 16) / 255, alpha: parseInt(h.slice(6, 8), 16) / 255,
    };
  }
  const parts = (m2) => m2[1].split(/[,\s/]+/).filter(Boolean);
  m = /^rgba?\(([^)]*)\)$/i.exec(s);
  if (m) {
    const p = parts(m);
    if (p.length < 3) return null;
    const ch = (v) => (v.indexOf('%') >= 0 ? parseFloat(v) / 100 : parseFloat(v) / 255);
    const a = p[3] === undefined ? 1
      : (p[3].indexOf('%') >= 0 ? parseFloat(p[3]) / 100 : parseFloat(p[3]));
    const out = { red: ch(p[0]), green: ch(p[1]), blue: ch(p[2]), alpha: a };
    return Object.values(out).some((v) => Number.isNaN(v)) ? null : out;
  }
  m = /^hsla?\(([^)]*)\)$/i.exec(s);
  if (m) {
    const p = parts(m);
    if (p.length < 3) return null;
    const h = (((parseFloat(p[0]) % 360) + 360) % 360) / 360;
    const sat = parseFloat(p[1]) / 100;
    const light = parseFloat(p[2]) / 100;
    const a = p[3] === undefined ? 1
      : (p[3].indexOf('%') >= 0 ? parseFloat(p[3]) / 100 : parseFloat(p[3]));
    if ([h, sat, light, a].some((v) => Number.isNaN(v))) return null;
    return Object.assign(ideHslToRgb(h, sat, light), { alpha: a });
  }
  return null;
}
function ideColorHex(c) {
  const h = (v) => Math.max(0, Math.min(255, Math.round((Number(v) || 0) * 255))).toString(16).padStart(2, '0');
  const alpha = Number(c.alpha);
  return '#' + h(c.red) + h(c.green) + h(c.blue) + (alpha < 1 ? h(alpha) : '');
}
let _ideColorRegistered = false;
function ideRegisterColorProviders(monaco) {
  if (_ideColorRegistered || !monaco || !monaco.languages) return;
  _ideColorRegistered = true;
  const provider = {
    provideDocumentColors(model) {
      const text = model.getValue();
      const out = [];
      IDE_COLOR_RE.lastIndex = 0;          // 带 g 的正则：每次重扫前归零
      let m;
      while ((m = IDE_COLOR_RE.exec(text))) {
        const color = ideParseColorToken(m[0]);
        if (!color) continue;
        const a = model.getPositionAt(m.index);
        const b = model.getPositionAt(m.index + m[0].length);
        out.push({ color: color, range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column) });
      }
      return out;
    }, provideColorPresentations(model, info) {
      const hex = ideColorHex(info.color || {});
      return [{ label: hex, textEdit: { range: info.range, text: hex } }];
    },
  };
  IDE_COLOR_LANGS.forEach((lang) => {
    try { monaco.languages.registerColorProvider(lang, provider); } catch (e) { /* 忽略 */ }
  });
}
function ideEnsureEditor(monaco, gid) {
  const g = ideGroup(gid || 'left');
  if (!monaco) return null;
  if (g.editor) return g.editor;
  ideRegisterColorProviders(monaco);
  const host = $(g.hostSel);
  if (!host) return null;
  const d = state.ideMonacoDefaults || {};
  /* 编辑器选项**不写死任何字体相关项**：留空即用 Monaco 内置默认，而 Monaco 的默认值
     就是 VS Code 的默认值（内置 Monaco 的 EDITOR_FONT_DEFAULTS：
       fontFamily Windows = "Consolas, 'Courier New', monospace" / macOS = Menlo…、
       fontSize = 14（macOS 12）、fontWeight = normal、lineHeight = 0（由编辑器按字号算）、
       letterSpacing = 0；
     另外 scrollBeyondLastLine 默认 true、smoothScrolling 默认 false、padding 默认 0）。
     以前这里写死了 fontSize 13 / tabSize 2 / padding.top 8 / smoothScrolling:true，
     都属于「自定义偏离」，已按 VS Code 官方默认移除。
     只有用户主动「从 VS Code 导入设置」时才用导入值覆盖（见 ideImportVsCode）。 */
  const opt = {
    value: '', language: 'plaintext', theme: ideMonacoThemeName(), automaticLayout: true,
    renderWhitespace: ideWhitespaceMode(),   // 由「设置 → 外观与对话 → 空白字符」控制
    breadcrumbs: { enabled: true },          // 编辑器顶部的路径层级（VS Code 默认开启）
    // AI 补全用 Monaco 原生的灰色 ghost text；不要悬浮工具条（Tab 接受 / Esc 关闭）
    inlineSuggest: { enabled: true, showToolbar: 'never' },
  };
  if (d.fontSize) opt.fontSize = d.fontSize;
  if (d.tabSize) opt.tabSize = d.tabSize;
  if (d.fontFamily) opt.fontFamily = d.fontFamily;
  if (d.wordWrap) opt.wordWrap = d.wordWrap;
  if (typeof d.mouseWheelZoom === 'boolean') opt.mouseWheelZoom = d.mouseWheelZoom;
  const ed = monaco.editor.create(host, opt);
  g.editor = ed;
  // 编辑器聚焦时也走 VS Code 语义：F8 问题跳转、Alt+←/→ 文件导航历史、Ctrl+\ 分屏
  try {
    const KM = monaco.KeyMod;
    const KC = monaco.KeyCode;
    ed.addCommand(KM.Shift | KC.F8, () => ideProblemJump(-1));
    ed.addCommand(KC.F8, () => ideProblemJump(1));
    ed.addCommand(KM.Alt | KC.LeftArrow, () => ideNavGo(-1));
    ed.addCommand(KM.Alt | KC.RightArrow, () => ideNavGo(1));
    ed.addCommand(KM.CtrlCmd | KC.Backslash, () => ideSplitToggle());
  } catch (e) { /* 命令注册失败不影响编辑器 */ }
  // 编辑器字号缩放（与聊天框独立）：只需对主编辑区下发一次
  if (g.id === 'left' && typeof window.gmApplyEditorZoom === 'function') window.gmApplyEditorZoom();
  ed.onDidFocusEditorText(() => {
    if (state.ideActiveGroup !== g.id) ideSetActiveGroup(g.id);
  });
  ed.onDidChangeModelContent(() => {
    if (ideSuppressDirty) return;        // 外部改动 / 程序化重载不算用户编辑
    const rel = g.open;
    if (!rel) return;
    ideSetDirty(rel, true);
    if (window.GMIDE && GMIDE.probe) GMIDE.probe.mark('editor.edit', { rel: rel });
    if (typeof ideDraftSchedule === 'function') ideDraftSchedule(rel);
    // 开始编辑 = 这个标签被固定，之后打开别的文件不再顶掉它
    if (g.id === state.ideActiveGroup && g.preview && g.preview === rel) idePinTab(rel);
    ideAutosaveSchedule(rel);              // 自动保存（afterDelay 档）；后台分组也照常保存
    if (g.id === state.ideActiveGroup) {
      ideMdSchedule(rel);                  // 所有显示该文件 Markdown 预览的分组跟着打字实时刷新（节流）
      ideMdLintSchedule(rel);              // Markdown 语法检查（波浪线 + 问题面板）
    }
  });
  ed.onDidScrollChange(() => {
    if (typeof ideMdSyncFromEditor === 'function') { try { ideMdSyncFromEditor(g.id); } catch (e) { /* 忽略 */ } }
  });
  // onFocusChange 档：编辑区失焦时保存当前文件
  ed.onDidBlurEditorText(() => {
    if (ideAutosaveMode() !== 'onFocusChange') return;
    if (g.open && state.ideDirtyMap[g.open]) saveIdeFileAt(g.open);
  });
  ed.onDidChangeCursorPosition((e) => {
    if (g.id !== state.ideActiveGroup) return;
    const el = $('#ide-status-pos');
    if (el) el.textContent = '行 ' + e.position.lineNumber + '，列 ' + e.position.column;
    if (g.open) ideSymbolCrumbSchedule();
    if (typeof ideMdCursorChanged === 'function') { try { ideMdCursorChanged(g.id); } catch (err) { /* 忽略 */ } }
  });
  ideAiInit(ed, monaco);
  ideIntelBindKeys(ed, monaco);
  ideIntelBindHover(monaco);
  debugBindEditor(ed, monaco, g.id);
  debugApplyDecorations();
  return ed;
}
/* ============================================================
   AI 内联补全（Tab 补全）
   ------------------------------------------------------------
   交互对齐 Trae / Copilot：光标停顿后出灰色 ghost text，Tab 接受、Esc 关闭。
   · 只在行尾 / 后面只剩收尾符号时请求，避免在标识符中间乱补；
   · 每次请求带取消：光标一动旧结果直接丢弃（Monaco 的 cancellation token）；
   · 没配 light_model 时不生效（避免拿主模型每 350ms 烧一次 token）。
   ============================================================ */
const IDE_AI_LANGS = ['javascript', 'typescript', 'python', 'html', 'css', 'scss',
  'less', 'json', 'shell', 'powershell', 'bat', 'yaml', 'java', 'c', 'cpp',
  'csharp', 'go', 'rust', 'php', 'ruby', 'sql', 'lua', 'vue'];
// 最近一次「已交给 Monaco 的建议」：用于判断 Tab 该不该被拦截。
// 内容 / 光标一变就失效，不会出现「按 Tab 却没东西可接受」的死键位。
// texts 是本次请求的全部候选，Alt+] / Alt+[ 在它们之间切换。
const IDE_AI = { key: '', texts: [], text: '', ver: -1, line: -1, col: -1, ctrl: null, hintShown: false };
function ideAiReady() {
  const c = state.config || {};
  if (c.ide_ai_complete === false) return false;
  return !!String(c.light_model || '').trim();
}
function ideAiNotReadyHint() {
  const openSettings = () => { if (window.gmOpenSettings) window.gmOpenSettings({ tab: 'chat' }); };
  if (IDE_AI.hintShown) { toast('AI Tab 补全需要先配置轻量模型（设置 → 模型接入）'); return; }
  IDE_AI.hintShown = true;
  toast('AI Tab 补全需要先配置轻量模型（设置 → 模型接入 → 轻量任务的模型）', 'info', {
    action: { label: '打开设置', run: openSettings },
  });
}
/** Esc / 取消：中止在途请求，立即清空并隐藏 ghost 建议（不阻塞输入）。 */
function ideAiCancel() {
  if (window.GMIDE && GMIDE.probe) GMIDE.probe.mark('ai.cancel');
  IDE_AI.text = '';
  IDE_AI.texts = [];
  IDE_AI.key = '';
  const ctrl = IDE_AI.ctrl;
  IDE_AI.ctrl = null;
  if (ctrl) { try { ctrl.abort(); } catch (e) { /* 忽略 */ } }
  try {
    const groups = ideGroupsInit();
    Object.keys(groups).forEach((k) => {
      const ed = groups[k].editor;
      if (ed) { try { ed.trigger('ide-ai', 'editor.action.inlineSuggest.hide', null); } catch (e) { /* 忽略 */ } }
    });
  } catch (e) { /* 编辑器未就绪 */ }
}
function ideAiDelay() {
  const n = Number((state.config || {}).ide_ai_complete_delay_ms);
  return Number.isFinite(n) && n >= 0 ? n : 350;
}
function ideAiSleep(ms, token) {
  return new Promise((resolve) => {
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    const timer = setTimeout(fin, ms);
    if (token && token.onCancellationRequested) {
      token.onCancellationRequested(() => { clearTimeout(timer); fin(); });
    }
  });
}
async function ideAiFetch(rel, model, position, token) {
  const full = model.getValue();
  const offset = model.getOffsetAt(position);
  const prefix = full.slice(Math.max(0, offset - 6000), offset);
  const suffix = full.slice(offset, offset + 2000);
  const key = rel + '|' + model.getVersionId() + '|' + offset;
  if (key === IDE_AI.key) return IDE_AI.texts;
  if (window.GMIDE && GMIDE.probe) GMIDE.probe.mark('ai.complete.start', { rel: rel });
  if (IDE_AI.ctrl) { try { IDE_AI.ctrl.abort(); } catch (e) { /* 忽略 */ } }
  const ctrl = new AbortController();
  IDE_AI.ctrl = ctrl;
  if (token && token.onCancellationRequested) token.onCancellationRequested(() => ctrl.abort());
  let data = null;
  try {
    const res = await fetch('/api/ide/complete', {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({
        session_id: state.sessions.current, path: rel, language: model.getLanguageId(), prefix: prefix, suffix: suffix,
        candidates: 2,
      }), signal: ctrl.signal,
    });
    if (res.ok) data = await res.json();
  } catch (e) {
    if (IDE_AI.ctrl === ctrl) IDE_AI.ctrl = null;
    return [];                       // 取消 / 断网 / 超时：静默，不打扰编辑
  } finally {
    if (IDE_AI.ctrl === ctrl) IDE_AI.ctrl = null;
  }
  if (ctrl.signal.aborted || (token && token.isCancellationRequested)) return [];
  let list = [];
  if (data && data.ok) {
    if (Array.isArray(data.texts)) list = data.texts.map((x) => String(x || '')).filter(Boolean);
    else if (data.text) list = [String(data.text)];
  }
  IDE_AI.key = key;
  IDE_AI.texts = list;
  if (window.GMIDE && GMIDE.probe) GMIDE.probe.mark('ai.complete.end', { rel: rel, suggestions: list.length });
  return list;
}
async function ideAiProvide(model, position, token) {
  if (!ideAiReady()) return { items: [] };
  // 只服务当前编辑分组里正在编辑的模型：diff / git-diff 那些编辑器也会命中同一个 provider
  const editor = ideEditorForModel(model);
  if (!editor) return { items: [] };
  if (IDE_AI_LANGS.indexOf(model.getLanguageId()) < 0) return { items: [] };
  const line = model.getLineContent(position.lineNumber);
  const before = line.slice(0, position.column - 1);
  const after = line.slice(position.column - 1);
  // 行尾 / 后面只剩收尾符号：一定要补；行中只在「光标不在标识符中间」时补，
  // 否则改名或写长变量名时会被一堆无关建议打断。
  const tailOnly = /^[ \t]*[)\]};,]*[ \t]*$/.test(after);
  const inWord = /[\w$]$/.test(before) && /^[\w$]/.test(after);
  if (!tailOnly && inWord) return { items: [] };
  if (!before.trim() && !after.trim()) return { items: [] };          // 空行不补
  await ideAiSleep(ideAiDelay(), token);
  if (token && token.isCancellationRequested) return { items: [] };
  const verAtStart = model.getVersionId();
  const grp = ideGroupOfEditor(editor);
  const texts = await ideAiFetch((grp && grp.open) || state.ideOpen || '', model, position, token);
  if (!texts.length || (token && token.isCancellationRequested)) return { items: [] };
  // 请求期间内容 / 光标可能已经变了：过期结果不交给 Monaco，也不写进 Tab 判定状态
  const cur = editor.getPosition();
  if (model.getVersionId() !== verAtStart || !cur ||
      cur.lineNumber !== position.lineNumber || cur.column !== position.column) {
    return { items: [] };
  }
  IDE_AI.ver = model.getVersionId();
  IDE_AI.model = model;
  IDE_AI.line = position.lineNumber;
  IDE_AI.col = position.column;
  IDE_AI.text = texts[0];
  return { items: texts.map((t) => ({ insertText: t })) };
}
let ideAiProviderBound = false;
function ideAiInit(editor, monaco) {
  // provider 是 Monaco 全局的：两个分屏共用一个，只注册一次
  if (!ideAiProviderBound) {
    const provider = {
      provideInlineCompletions: (model, position, ctx, token) => ideAiProvide(model, position, token),
      freeInlineCompletions: () => {},
    };
    IDE_AI_LANGS.forEach((lang) => {
      try { monaco.languages.registerInlineCompletionsProvider(lang, provider); }
      catch (e) { /* 旧版本 Monaco 没有这个 API：静默停用 */ }
    });
    ideAiProviderBound = true;
  }
  if (!editor || editor.__gmAiBound) return;
  editor.__gmAiBound = true;
  // Tab 接受：只在「建议确实存在且位置没变」时劫持，否则保持缩进
  editor.onKeyDown((e) => {
    if (e.keyCode === monaco.KeyCode.Escape) { ideAiCancel(); return; }
    if (e.keyCode !== monaco.KeyCode.Tab) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const model = editor.getModel();
    const pos = editor.getPosition();
    if (!model || !pos || !IDE_AI.text) return;
    if (IDE_AI.model && IDE_AI.model !== model) return;
    if (IDE_AI.ver !== model.getVersionId()) return;
    if (IDE_AI.line !== pos.lineNumber || IDE_AI.col !== pos.column) return;
    e.preventDefault();
    e.stopPropagation();
    IDE_AI.text = '';
    IDE_AI.texts = [];
    editor.trigger('ide-ai', 'editor.action.inlineSuggest.commit', null);
  });
  // Alt+] / Alt+[ 在多个候选之间切换（对齐 Trae / Copilot）
  try {
    editor.addAction({
      id: 'ide-ai-next', label: '下一个 AI 补全候选', keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.BracketRight],
      run: (ed) => { ed.trigger('ide-ai', 'editor.action.inlineSuggest.showNext', null); },
    });
    editor.addAction({
      id: 'ide-ai-prev', label: '上一个 AI 补全候选', keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.BracketLeft],
      run: (ed) => { ed.trigger('ide-ai', 'editor.action.inlineSuggest.showPrevious', null); },
    });
  } catch (e) { /* 忽略：旧版本 Monaco 没有多候选切换 */ }
  // Alt+\ 手动触发一次（自动模式下用来「催」一下）
  try {
    editor.addAction({
      id: 'ide-ai-trigger', label: '触发 AI 补全',
      keybindings: [monaco.KeyMod.Alt | 92],      // 92 = KeyCode.Backslash
      run: (ed) => {
        if (!ideAiReady()) { ideAiNotReadyHint(); return; }
        ed.trigger('ide-ai', 'editor.action.inlineSuggest.trigger', null);
      },
    });
  } catch (e) { /* 忽略：快捷键注册失败不影响自动补全 */ }
}
// 编辑器主题跟随 IDE 主题（与 Solo 界面主题解耦；配置为空时才回落到界面的明暗）
function ideSyncMonacoTheme() {
  const m = state.ideMonaco;
  if (m) m.editor.setTheme(ideMonacoThemeName());
  // 笔记源码模式也用同一份 Monaco：一并切主题（由 notes.js 暴露）
  if (typeof window.notesSourceSyncTheme === 'function') {
    try { window.notesSourceSyncTheme(); } catch (e) { /* 忽略 */ }
  }
}
/* Monaco 主题跟随界面明暗：loadMonaco 内注册 gm-light / gm-dark，让编辑器底色与 --bg 对齐（失败回退内置 vs / vs-dark）。 */
const IDE_WS_MODES = ['none', 'selection', 'trailing', 'boundary', 'all'];
let ideMonacoThemesReady = false;
function ideMonacoThemeName() {
  if (ideMonacoThemesReady) return isDarkTheme() ? 'gm-dark' : 'gm-light';
  return isDarkTheme() ? 'vs-dark' : 'vs';
}
// 空白字符可视化档位（默认「全部」＝能看见每一个空格）
function ideWhitespaceMode() {
  const v = String((state.config && state.config.ide_whitespace) || 'all');
  return IDE_WS_MODES.indexOf(v) >= 0 ? v : 'all';
}
function ideApplyWhitespace() {
  const groups = ideGroupsInit();
  Object.keys(groups).forEach((k) => {
    const ed = groups[k].editor;
    if (ed) { try { ed.updateOptions({ renderWhitespace: ideWhitespaceMode() }); } catch (e) { /* 忽略 */ } }
  });
}
/* ============================================================
   编辑器快捷键（VS Code 原生）的「改键」同步
   ------------------------------------------------------------
   设计要点：**默认零介入**。
   · 没有任何自定义时，本函数一条 keybinding 都不下发 → Monaco 用自己的默认键，
     行为就是 VS Code 原生（多光标 / 只读 / 查找框开着 等边界场景都由它自己管）。
   · 只有用户给某条 editor 规则改了键，才下发两条规则：
       ① { keybinding: 原键, command: null }  解绑 Monaco 的默认键
          （否则会变成"新旧两个键都能触发"，与"改键"的语义不符）
       ② { keybinding: 新键, command: mono, when: 'editorTextFocus' }
          把新键绑回同一个动作。
     两件事都交给 Monaco 自己的 keybinding 服务完成 —— 所以我们**不需要拦截键盘事件**，
     也就不会踩「焦点判断写错 → 键被吞掉 / 在聊天框里误触发」这类坑。
   · 「重置为默认」会重新调用本函数：先 dispose 上一次的动态绑定，再（可能）下发新的，
     于是回到"零介入"。 */
let _editorKb = null;
// 编辑器是否拥有键盘焦点（Monaco 的输入区是它自己的隐藏 textarea）
function ideEditorFocused() {
  const ed = state.ideEditor;
  return !!(ed && typeof ed.hasTextFocus === 'function' && ed.hasTextFocus());
}
// 'Alt+Shift+ArrowUp' → Monaco 的 keybinding 数字；名字解析不出来返回 null（**不猜**）
function ideMonacoKeybinding(spec) {
  const m = state.ideMonaco;
  const p = hkMonacoParts(spec);
  if (!m || !p) return null;
  let n = (m.KeyCode || {})[p.key];
  if (typeof n !== 'number') return null;
  p.mods.forEach((k) => {
    const v = (m.KeyMod || {})[k];
    if (typeof v === 'number') n |= v;
  });
  return n;
}
function ideMonacoChordBinding(m, spec) {
  const seq = String(spec || '').trim().split(/\s+/).filter(Boolean);
  if (!seq.length) return null;
  if (seq.length === 1) return ideMonacoKeybinding(seq[0]);
  if (seq.length !== 2) return null;
  const a = ideMonacoKeybinding(seq[0]);
  const b = ideMonacoKeybinding(seq[1]);
  if (a == null || b == null) return null;
  const km = m && m.KeyMod;
  if (!km || typeof km.chord !== 'function') return null;
  return km.chord(a, b);
}
let _ideChordCmdM = null;
function ideEnsureChordCommands(m) {
  if (!m || !m.editor || typeof m.editor.addCommand !== 'function') return;
  if (_ideChordCmdM === m) return;
  _ideChordCmdM = m;
  HK_DEFS.forEach((d) => {
    if (!d || d.scope !== 'ide' || d.dyn || d.hold || d.displayOnly) return;
    if (!(d.keys || []).some((k) => typeof hkChordParts === 'function' && hkChordParts(k))) return;
    try {
      m.editor.addCommand({
        id: 'gm.chord.' + d.id,
        run: () => {
          if (typeof hkRunChordHit === 'function') { hkRunChordHit({ id: d.id }); return; }
          if (d.id === 'ide.mdPreviewSide' && typeof ideMdOpenToSide === 'function') void ideMdOpenToSide();
        },
      });
    } catch (e) { /* 忽略 */ }
  });
}
function ideApplyEditorKeybindings() {
  const m = state.ideMonaco;
  if (!m || !m.editor) return;
  ideEnsureChordCommands(m);
  if (typeof m.editor.addKeybindingRules !== 'function') return;
  if (_editorKb && typeof _editorKb.dispose === 'function') {
    try { _editorKb.dispose(); } catch (e) { /* 忽略 */ }     // 撤掉上一次的动态绑定
  }
  _editorKb = null;
  const ov = hkOverrides();
  const rules = [];
  HK_DEFS.forEach((d) => {
    // 没改过键 = 一个字都不动；改了（含解除绑定 = 空串）才需要介入 Monaco
    if (d.scope !== 'editor' || !d.mono || !Object.prototype.hasOwnProperty.call(ov, d.id)) return;
    (d.keys || []).forEach((k) => {
      const n = ideMonacoKeybinding(k);
      if (n != null) rules.push({ keybinding: n, command: null });
    });
    if (ov[d.id]) {
      const n2 = ideMonacoKeybinding(ov[d.id]);
      if (n2 != null) rules.push({ keybinding: n2, command: d.mono, when: 'editorTextFocus' });
    }
  });
  // 编辑器焦点下的 IDE chord（如 Ctrl+K V）：注册为 Monaco 规则执行，
  // 全局捕获在输入框 / 编辑器内让路，不再吞掉 Monaco 自带的 Ctrl+K 快捷键。
  const seenChord = new Set();
  HK_DEFS.forEach((d) => {
    if (!d || d.scope !== 'ide' || d.dyn || d.hold || d.displayOnly) return;
    if (!(d.keys || []).some((k) => typeof hkChordParts === 'function' && hkChordParts(k))) return;
    const keys = (typeof hkKeysOf === 'function') ? hkKeysOf(d.id) : (d.keys || []).slice();
    keys.forEach((spec) => {
      const kb = ideMonacoChordBinding(m, spec);
      if (kb == null || seenChord.has(kb)) return;
      seenChord.add(kb);
      rules.push({ keybinding: kb, command: 'gm.chord.' + d.id, when: 'editorTextFocus' });
    });
  });
  if (!rules.length) return;
  try { _editorKb = m.editor.addKeybindingRules(rules); }
  catch (e) { console.warn('[IDE] 应用编辑器自定义快捷键失败', e); }
}
function syncIdeRoot() {
  const s = curSession();
  const el = $('#ide-root');
  if (el) el.textContent = (s && s.sandbox) ? s.sandbox : '（未设置沙箱）';
}
// 切会话时重置工作区（沙箱可能不同），并在 IDE 模式下重新加载目录树
function resetIdeForSession() {
  Object.keys(state.ideModels || {}).forEach((k) => {
    try { state.ideModels[k].dispose(); } catch (e) { /* 忽略 */ }
  });
  state.ideModels = {};
  state.ideCache = {};
  state.ideDirtyMap = {};
  const groups = ideGroupsInit();
  Object.keys(groups).forEach((k) => {
    const g = groups[k];
    g.tabs = [];
    g.pinned = [];
    g.open = '';
    g.activeItem = '';
    g.preview = '';
    g.view = 'editor';
    g.md = false;
    g.mdActive = false;
    g.mdRel = '';
    g.mdEditMode = false;
    g.mdState = null;
    g.viewStates = {};
    if (g.editor && g.editor.getModel()) { try { g.editor.setModel(null); } catch (e) { /* 忽略 */ } }
    const w = ideGroupWrap(k);
    if (w) w.classList.remove('md-full');
  });
  if (state.ideSplit && typeof ideSplitToggle === 'function') ideSplitToggle(false);
  state.ideActiveGroup = 'left';
  state.ideDir = '';
  state.ideChanged.clear();
  state.ideGitMarks = {};
  state.ideGitDirs = {};
  state.ideDiffs = {};
  if (typeof ideExpanded !== 'undefined') ideExpanded.clear();
  state.ideTreeCache = new Map();
  state.ideTreeRev = 0;
  state.ideFileIndexCache = null;
  state.ideFileIndexPending = null;
  ideAutosaveClear();
  if (state.ideDiffModels) {
    state.ideDiffModels.forEach((m) => { try { m.dispose(); } catch (e) { /* 忽略 */ } });
    state.ideDiffModels = null;
  }
  if (window.GMIDE && GMIDE.preview && typeof GMIDE.preview.onSessionReset === 'function') {
    GMIDE.preview.onSessionReset();
  }
  ideShowView('editor');
  const t = $('#ide-text'); if (t) t.value = '';
  if (typeof renderIdeTabs === 'function') renderIdeTabs();
  ideUpdateStatus();
  if (state.uiMode === 'ide' && typeof loadIdeTree === 'function') loadIdeTree();
  if (typeof ideTermResetForSession === 'function') ideTermResetForSession();
  // 换会话：输入框上方的待审阅提示跟着切到新会话（有遗留改动就继续显示）；
  // 已卸载消息里的改动卡顺手清掉（下次写入 / 收尾会重建）。
  ideTipSid = state.sessions.current;
  if (typeof ideReviewTipRefresh === 'function') ideReviewTipRefresh();
  if (typeof ideReviewCardRefresh === 'function') ideReviewCardRefresh();
}
// 文件树图标：内联 SVG + 按扩展名着色（VS Code / Seti 风格近似，离线可用）
const IDE_SVG_FILE = '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="currentColor" d="M9.6 1.5H4.2A1.2 1.2 0 0 0 3 2.7v10.6a1.2 1.2 0 0 0 1.2 1.2h7.6a1.2 1.2 0 0 0 1.2-1.2V5.1L9.6 1.5Zm-.1 1.9 2.3 2.3H9.5V3.4Z"/></svg>';
const IDE_SVG_FOLDER = '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="currentColor" d="M1.6 3.2h4l1.3 1.5H14a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4.2a1 1 0 0 1 1-1Z"/></svg>';
const IDE_ICON_TYPES = {
  py: 'py', pyw: 'py', js: 'js', mjs: 'js', cjs: 'js', jsx: 'jsx',
  ts: 'ts', tsx: 'ts', json: 'json', html: 'html', htm: 'html', vue: 'vue',
  css: 'css', scss: 'scss', sass: 'scss', less: 'scss', md: 'md', markdown: 'md', xml: 'xml', yml: 'yml', yaml: 'yml',
  toml: 'toml', ini: 'toml', cfg: 'toml', conf: 'toml', sh: 'sh', bash: 'sh', zsh: 'sh', ps1: 'sh', bat: 'sh', cmd: 'sh',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'cs',
  java: 'java', go: 'go', rs: 'rs', php: 'php', rb: 'rb', sql: 'sql', lua: 'lua', txt: 'txt', log: 'txt', lock: 'lock',
  png: 'img', jpg: 'img', jpeg: 'img', gif: 'img', webp: 'img', bmp: 'img', svg: 'img', ico: 'img',
};
// Seti 主题里 js / py / md / json 这些不在 fileExtensions，而是在 languageIds；
// 这里补一份「扩展名 → VS Code languageId」的常用映射（与 VS Code 的语言注册表一致）。
const IDE_LANG_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascriptreact',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact',
  py: 'python', pyw: 'python', pyi: 'python', md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  json: 'json', jsonc: 'json', jsonl: 'jsonl', html: 'html', htm: 'html', xhtml: 'html',
  css: 'css', scss: 'scss', sass: 'sass', less: 'less', vue: 'vue', yml: 'yaml', yaml: 'yaml',
  sh: 'shellscript', bash: 'shellscript', zsh: 'shellscript', ps1: 'powershell', bat: 'bat', cmd: 'bat',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
  cs: 'csharp', java: 'java', go: 'go', rs: 'rust', php: 'php', rb: 'ruby',
  sql: 'sql', lua: 'lua', r: 'r', swift: 'swift', kt: 'kotlin', dart: 'dart',
  tex: 'latex', latex: 'latex', xml: 'xml', gradle: 'gradle',
  tf: 'terraform', tfvars: 'terraform', ex: 'elixir', exs: 'elixir', hs: 'haskell', clj: 'clojure', coffee: 'coffeescript',
  gitignore: 'ignore', gitattributes: 'ignore', env: 'dotenv',
};
function ideIconClass(name) {
  const n = String(name || '').toLowerCase();
  if (n === '.gitignore' || n === '.gitattributes' || n.endsWith('.lock') || n === 'package-lock.json') {
    return n.endsWith('.lock') ? 'ico-lock' : 'ico-git';
  }
  const ext = n.indexOf('.') >= 0 ? n.split('.').pop() : '';
  const t = IDE_ICON_TYPES[ext];
  return t ? ('ico-' + t) : 'ico-file';
}
// VS Code Seti 图标字体：优先按文件名 / 最长扩展名匹配；找不到就用主题的默认文件图标。
// 返回 {ch, color}；字体映射还没加载 / 类型缺失时返回 null，调用方回退内联 SVG。
function ideSetiIcon(name, isDir) {
  const map = window.GM_SETI;
  if (!map || !map.defs) return null;
  const mode = document.documentElement.getAttribute('data-theme-mode') === 'light'
    ? 'light' : 'dark';
  const pack = (mode === 'light' && map.light) ? map.light : map.dark;
  if (!pack) return null;
  const n = String(name || '').toLowerCase();
  let id = '';
  if (isDir) {
    id = (pack.folderNames || {})[n] || '';
    if (!id) return null;          // Seti 主题本身不带文件夹图标：继续用黄色 SVG
  } else {
    id = (pack.fileNames || {})[n] || '';
    if (!id && n.indexOf('.') >= 0) {
      const parts = n.split('.');
      for (let i = 1; i < parts.length && !id; i++) {
        const suffix = parts.slice(i).join('.');
        id = (pack.fileExtensions || {})[suffix] || '';
      }
    }
    if (!id) {
      const ext = n.indexOf('.') >= 0 ? n.split('.').pop() : '';
      const lang = IDE_LANG_BY_EXT[ext];
      if (lang) id = (pack.languageIds || {})[lang] || '';
    }
    if (!id) id = pack.file || '';
  }
  const def = (map.defs || {})[id];
  if (!def || !def[0]) return null;
  return { ch: def[0], color: def[1] || '' };
}
// 构建一个可复用的图标元素
function ideIcoEl(name, isDir) {
  const ico = document.createElement('span');
  ico.className = 'ide-ico';
  const seti = ideSetiIcon(name, isDir);
  if (seti) {
    ico.classList.add('seti');
    ico.textContent = seti.ch;
    if (seti.color) ico.style.color = seti.color;
    return ico;
  }
  ico.classList.add(isDir ? 'ico-folder' : ideIconClass(name));
  ico.innerHTML = isDir ? IDE_SVG_FOLDER : IDE_SVG_FILE;
  return ico;
}
/* 文件 / 目录改名或移动后，把所有以旧路径为前缀的运行时状态一起换到新路径。
   包括标签、Monaco model（URI 也要重建，否则面包屑还指向旧文件）、缓存、
   未保存标记、多选、AI 改动标记与断点。 */
function ideRemapPrefix(oldP, newP) {
  if (!oldP || !newP || oldP === newP) return;
  const under = (p) => p === oldP || p.indexOf(oldP + '/') === 0;
  const mapped = (p) => newP + p.slice(oldP.length);
  const groups = ideGroupsInit();
  Object.keys(groups).forEach((k) => {
    const g = groups[k];
    g.tabs = (g.tabs || []).map((p) => (under(p) ? mapped(p) : p));
    if (g.preview && under(g.preview)) g.preview = mapped(g.preview);
    if (g.open && under(g.open)) g.open = mapped(g.open);
    if (g.mdRel && under(g.mdRel)) g.mdRel = mapped(g.mdRel);
    const vs = g.viewStates || {};
    const nvs = {};
    Object.keys(vs).forEach((p) => { nvs[under(p) ? mapped(p) : p] = vs[p]; });
    g.viewStates = nvs;
  });
  state.ideSel = (state.ideSel || []).map((p) => (under(p) ? mapped(p) : p));
  Object.keys(state.ideModels || {}).forEach((p) => {
    if (!under(p)) return;
    const np = mapped(p);
    const model = state.ideModels[p];
    const dirty = !!state.ideDirtyMap[p];
    delete state.ideModels[p];
    delete state.ideDirtyMap[p];
    if (state.ideMonaco && model) {
      const text = model.getValue();
      try {
        const gs = ideGroupsInit();
        Object.keys(gs).forEach((k) => {
          const ed = gs[k].editor;
          if (ed && ed.getModel() === model) ed.setModel(null);
        });
      } catch (e) { /* 忽略 */ }
      try { model.dispose(); } catch (e) { /* 忽略 */ }
      const uri = state.ideMonaco.Uri.from({ scheme: 'sandbox', path: '/' + np });
      const nm = state.ideMonaco.editor.createModel(text, ideLangOf(np), uri);
      const ts = (state.ideMonacoDefaults || {}).tabSize;
      if (ts) nm.updateOptions({ tabSize: ts, insertSpaces: true });
      state.ideModels[np] = nm;
    } else if (model) {
      state.ideModels[np] = model;
    }
    state.ideDirtyMap[np] = dirty;
  });
  // 没有 Monaco model 的标签也要移植未保存标记
  Object.keys(state.ideDirtyMap || {}).forEach((p) => {
    if (!under(p)) return;
    state.ideDirtyMap[mapped(p)] = state.ideDirtyMap[p];
    delete state.ideDirtyMap[p];
  });
  Object.keys(state.ideCache || {}).forEach((p) => {
    if (!under(p)) return;
    state.ideCache[mapped(p)] = state.ideCache[p];
    delete state.ideCache[p];
  });
  if (state.ideChanged && state.ideChanged.size) {
    const next = new Set();
    state.ideChanged.forEach((p) => next.add(under(p) ? mapped(p) : p));
    state.ideChanged = next;
  }
  if (state.ideBreakpoints) {
    Object.keys(state.ideBreakpoints).forEach((p) => {
      if (!under(p)) return;
      state.ideBreakpoints[mapped(p)] = state.ideBreakpoints[p];
      delete state.ideBreakpoints[p];
    });
  }
  if (state.ideDir && under(state.ideDir)) state.ideDir = mapped(state.ideDir);
  if (state.ideClip && state.ideClip.paths) {
    state.ideClip.paths = state.ideClip.paths.map((p) => (under(p) ? mapped(p) : p));
  }
  // 重建 model 后重新挂回两个分组的编辑器
  const wasMdActive = !!(groups[state.ideActiveGroup] && groups[state.ideActiveGroup].mdActive);
  Object.keys(groups).forEach((k) => {
    const g = groups[k];
    if (!g.open || !state.ideModels[g.open]) return;
    if (g.id === state.ideActiveGroup) ideActivate(g.open);
    else if (g.editor) { try { g.editor.setModel(state.ideModels[g.open]); } catch (e) { /* 忽略 */ } }
  });
  if (wasMdActive) {
    const ag = ideGroup();
    if (ag.md) ideMdShowContent(ag.id);
  }
}
/* 拖拽移动：后端只做「同一沙箱内的移动」，目标已存在会拒绝。
   打开着的标签 / 缓存 / 未保存标记都要跟着换路径，否则会指向不存在的文件。 */
/* 外部改动监听：目录树靠服务端 fs.watch 增量推送（sandbox_tree → ideOnTreeChanged），
   这里保留 5 秒一次「当前打开文件」检查；每 15 秒额外核对一次根目录做兜底。
   不再轮询整棵树。 */
const IDE_WATCH_MS = 5000;
let ideWatchTimer = 0;
let ideWatchTicks = 0;
let ideSuppressDirty = false;      // 程序化 setValue 期间不把文件标成「未保存」
const ideAutoTimers = new Map();   // rel -> 自动保存防抖计时器（按文件分开，切标签不互相踩）
/** 自动保存档位：off / afterDelay / onFocusChange（设置页写入 config）。 */
function ideAutosaveMode() {
  const c = state.config || {};
  return String(c.ide_autosave || 'off');
}
function ideAutosaveSchedule(relIn) {
  if (ideAutosaveMode() !== 'afterDelay') return;
  const rel = relIn || state.ideOpen;
  if (!rel) return;
  const old = ideAutoTimers.get(rel);
  if (old) clearTimeout(old);
  const timer = setTimeout(() => {
    ideAutoTimers.delete(rel);
    if (state.ideDirtyMap[rel]) saveIdeFileAt(rel);
  }, 1200);
  ideAutoTimers.set(rel, timer);
}
function ideAutosaveClear(rel) {
  if (rel) {
    const t = ideAutoTimers.get(rel);
    if (t) clearTimeout(t);
    ideAutoTimers.delete(rel);
    return;
  }
  ideAutoTimers.forEach((t) => clearTimeout(t));
  ideAutoTimers.clear();
}
function ideWatchStart() {
  ideWatchStop();
  ideWatchTimer = setInterval(ideWatchTick, IDE_WATCH_MS);
}
function ideWatchStop() {
  if (ideWatchTimer) { clearInterval(ideWatchTimer); ideWatchTimer = 0; }
}
async function ideWatchTick() {
  if (state.uiMode !== 'ide' || !state.sessions.current) return;
  // 窗口不可见（最小化 / 切到别的应用）时暂停轮询：避免后台无谓唤醒
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  ideWatchTicks += 1;
  // 兜底：万一 watcher 失效，每 15 秒只核对一次根目录（不再拉整棵树）
  if (ideWatchTicks % 3 === 0 && state.ideTreeCache instanceof Map && state.ideTreeCache.has('')) {
    const sid = state.sessions.current;
    try {
      const r = await api('/api/sandbox/tree', { session_id: sid, path: '' });
      if (r && r.ok && r.tree && sid === state.sessions.current) {
        const ch = r.tree.children || [];
        const old = state.ideTreeCache.get('');
        const rev = Number(r.rev) || 0;
        if (JSON.stringify(ch) !== JSON.stringify(old)) {
          state.ideTreeCache.set('', ch);
          state.ideTree = r.tree;
          state.ideTreeRev = rev;
          state.ideFileIndexCache = null;
          renderIdeTree(r.tree);
          ideSyncTreeActive();
        } else if (rev > (Number(state.ideTreeRev) || 0)) {
          state.ideTreeRev = rev;
        }
      }
    } catch (e) { /* 忽略 */ }
  }
  const rel = state.ideOpen;
  if (!rel || state.ideDirtyMap[rel] || !state.ideMonaco) return;
  const model = state.ideModels[rel];
  if (!model) return;
  const sid = state.sessions.current;
  let f = null;
  try {
    const ex = await fetch('/api/sandbox/exists', {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ session_id: sid, path: rel }),
    }).then((res) => res.json()).catch(() => ({ ok: false }));
    if (!ex || !ex.ok || !ex.exists || sid !== state.sessions.current || rel !== state.ideOpen
      || state.ideModels[rel] !== model) return;
    f = await api('/api/sandbox/file', { session_id: sid, path: rel });
  } catch (e) { return; }
  if (!f || !f.ok) return;
  // 等待请求期间可能切了文件/会话、模型被替换/释放，或用户已经开始输入：以最新状态为准
  if (rel !== state.ideOpen || sid !== state.sessions.current || state.ideModels[rel] !== model) return;
  if (state.ideDirtyMap[rel]) {
    toast('「' + rel + '」在磁盘上有更新；已保留你正在编辑的内容', 'error');
    return;
  }
  const text = f.text || '';
  // mtime 与内容同步更新：内容没变但磁盘被 touch 过时，保存也不该误报冲突
  if (state.ideCache[rel]) {
    state.ideCache[rel].text = text;
    state.ideCache[rel].mtime = Number(f.mtime) || 0;
  }
  if (text === model.getValue()) return;
  const pos = state.ideEditor && state.ideEditor.getPosition();
  ideSuppressDirty = true;
  try { model.setValue(text); } finally { ideSuppressDirty = false; }
  ideSetDirty(rel, false);              // 外部载入不算用户修改
  if (pos && state.ideEditor) { try { state.ideEditor.setPosition(pos); } catch (e) { /* 忽略 */ } }
  toast('「' + rel + '」已在外部修改，已重新载入');
  if (ideLspEligible(rel)) ideIntelSchedule(rel);
}
async function setUiMode(mode) {
  const target = (mode === 'ide' || mode === 'hall' || mode === 'work' || mode === 'plugins') ? mode : 'solo';
  const seq = ++_uiModeSeq;
  if (target === 'ide' && !ideGroupReady) await ensureIdeGroup();
  if (seq !== _uiModeSeq) return;
  applyUiMode(target);
  // /api/config 是增量合并：只提交 ui_mode，避免整份配置里某个无关字段校验失败
  // 把这次切换一起打回（那样就只剩 localStorage，服务端首帧注入会读到旧模式）。
  const patch = { ui_mode: state.uiMode };
  api('/api/config', patch).then(() => {
    state.config = Object.assign({}, state.config || {}, patch);
  }).catch(() => {});
}
/* ---------- 标签页 / 状态栏 / 侧边栏切换 ---------- */
/* 某文件的待审变更统计：直接从审阅队列聚合，
   处理掉就自动变空 —— 不需要另存一张表，也不会残留旧数字。 */
function ideChangeStatOf(rel) {
  let adds = 0, dels = 0, n = 0;
  const seen = [];
  (state.ideReview || []).concat(state.ideReviewPending || []).forEach((it) => {
    if (!it || it.path !== rel || seen.indexOf(it) >= 0) return;   // 流式期间同一条会同时在两个队列里
    seen.push(it);
    adds += Number(it.adds) || 0;
    dels += Number(it.dels) || 0;
    n += 1;
  });
  return n ? { adds: adds, dels: dels } : null;
}
function ideProblemJump(dir) {
  const ed = state.ideEditor;
  const m = state.ideMonaco;
  const model = ed && ed.getModel();
  if (!ed || !m || !model) return;
  const all = m.editor.getModelMarkers({ resource: model.uri }).filter((x) => (Number(x.severity) || 0) > 0);
  let markers = all
    .filter((x) => (Number(x.severity) || 0) >= 4)     // 优先 warning / error
    .sort((a, b) => (a.startLineNumber - b.startLineNumber) || (a.startColumn - b.startColumn));
  if (!markers.length) {
    markers = all.sort((a, b) => (a.startLineNumber - b.startLineNumber) || (a.startColumn - b.startColumn));
  }
  if (!markers.length) return toast('当前文件没有问题');
  const pos = ed.getPosition() || { lineNumber: 1, column: 1 };
  const key = (x) => x.startLineNumber * 100000 + x.startColumn;
  const cur = key(pos);
  let target = null;
  if (dir > 0) {
    target = markers.find((x) => key(x) > cur) || markers[0];
  } else {
    const before = markers.filter((x) => key(x) < cur);
    target = before.length ? before[before.length - 1] : markers[markers.length - 1];
  }
  ed.revealLineInCenter(target.startLineNumber);
  ed.setPosition({ lineNumber: target.startLineNumber, column: target.startColumn });
  ed.focus();
  toast((Number(target.severity) === 8 ? '错误：' : '警告：') + (target.message || ''));
}
/* Zen：隐藏活动栏 / 侧栏 / 对话 / 状态栏 / 底部面板，编辑区占满。 */
function ideZenToggle(force) {
  const on = (typeof force === 'boolean') ? force : !document.body.classList.contains('ide-zen');
  document.body.classList.toggle('ide-zen', on);
  ideLayoutEditors();
  toast(on ? '已进入 Zen 模式：Ctrl+Alt+Z / Esc 退出' : '已退出 Zen 模式');
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !document.body.classList.contains('ide-zen')) return;
  if (document.querySelector('.modal:not(.hidden)')) return;
  e.preventDefault();
  ideZenToggle(false);
}, true);
/* 只更新标签上的未保存圆点：打字时不再重建整条标签栏。
   同一文件可能同时开在左右两个分组里，两个标签都要更新。 */
function ideTabEls(rel) {
  return $$('.ide-tabs .ide-tab').filter((el) => el.dataset.path === rel);
}
function ideSetDirty(rel, on) {
  if (!rel) return;
  state.ideDirtyMap[rel] = !!on;
  ideTabEls(rel).forEach((tab) => {
    let dot = tab.querySelector('.ide-tab-dot');
    if (on && !dot) {
      dot = document.createElement('span');
      dot.className = 'ide-tab-dot';
      dot.textContent = '●';
      const anchor = tab.querySelector('.ide-tab-stat') || tab.querySelector('.ide-tab-x');
      tab.insertBefore(dot, anchor);
    } else if (!on && dot) {
      dot.remove();
    }
  });
  if (!on && typeof ideDraftClear === 'function') ideDraftClear(rel);
  ideUpdateStatus();
}
function ideUpdateStatus() {
  const rel = state.ideOpen;
  const activeId = state.ideActiveItem || rel;
  const browserItem = typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(activeId);
  const bMeta = browserItem && state.ideBrowserMeta ? state.ideBrowserMeta[activeId] : null;
  const c = (rel && state.ideCache[rel]) || {};
  // 没有打开文件且没有后台任务时整条状态栏不占位；有任务时保持可见（任务条需要被看到）
  const hasTasks = !!(window.GMIDE && GMIDE.tasks && typeof GMIDE.tasks.count === 'function' && GMIDE.tasks.count() > 0);
  const bar = document.querySelector('.ide-status');
  if (bar) bar.classList.toggle('hidden', !browserItem && !rel && !hasTasks);
  // 状态栏左侧只放文件名（完整路径进 title）：VS Code 的状态栏不放路径，长路径会把整条压满
  const p = $('#ide-status-path');
  if (p) {
    if (browserItem) {
      p.textContent = (bMeta && (bMeta.title || bMeta.rel || bMeta.url)) || '浏览器页面';
      p.title = (bMeta && bMeta.url) || '';
    } else {
      p.textContent = rel ? rel.split('/').pop() : '—';
      p.title = rel || '';
    }
  }
  const enc = $('#ide-status-enc');
  if (enc) {
    enc.textContent = browserItem ? ''
      : (rel
        ? (c.image ? (c.size != null ? (Math.max(1, Math.round(c.size / 1024)) + ' KB') : '')
          : (ideIsPdf(rel) ? '' : (c.enc || 'UTF-8')))
        : '');
  }
  const lang = $('#ide-status-lang');
  if (lang) lang.textContent = browserItem ? '浏览器' : (rel ? (c.image ? '图片' : (ideIsPdf(rel) ? 'PDF' : ideLangOf(rel))) : '');
  const pos = $('#ide-status-pos'); if (pos && (browserItem || c.image)) pos.textContent = '';
  const d = $('#ide-status-dirty'); if (d) d.classList.toggle('hidden', !(!browserItem && rel && state.ideDirtyMap[rel]));
}
/* 保存成功的反馈走状态栏（VS Code 也是在状态栏而不弹窗）：
   临时占用编码那一格，2 秒后恢复。Ctrl+S 连着按也不会叠一堆 toast。 */
let _ideFlashTimer = null;
function ideFlashStatus(text) {
  const el = $('#ide-status-enc');
  if (!el) return;
  el.textContent = text;
  el.classList.add('ide-status-flash');
  clearTimeout(_ideFlashTimer);
  _ideFlashTimer = setTimeout(() => {
    el.classList.remove('ide-status-flash');
    ideUpdateStatus();
  }, 2000);
}
/* ---------------- 语言服务前台化（pyright） ----------------
   后端 app/api/ide_intel.py 把 lsp.py 的结构化接口暴露出来；这里做四件事：
     1. 打开 / 保存 Python 文件后拉诊断 → Monaco 波浪线 + 问题面板
     2. 大纲（documentSymbol）
     3. 转到定义 / 查找引用（跨文件跳转；多条结果落到「结果」页签）
     4. 重命名符号（先出方案，确认后一次写盘，走 undo 栈）
   只接 Python；其它语言一次请求都不发，避免在没装 pyright 的机器上反复报错。 */
const IDE_INTEL = {
  tab: 'problems',      // problems | outline | results
  open: false, file: '', items: [], symbols: [], results: [],
  avail: null,          // null 未知 / true 可用 / false 不可用
  error: '', timer: 0, loading: false,
};
function ideLspEnabled() {
  const c = state.config || {};
  return c.lsp_enabled !== false;      // 设置页默认开启
}
function ideLspEligible(rel) {
  if (!ideLspEnabled()) return false;
  return /\.pyi?$/i.test(String(rel || ''));
}
function ideIntelUpdateBadge() {
  const el = $('#ide-status-problems');
  if (!el) return;
  const errs = IDE_INTEL.items.filter((x) => x.severity === 8).length;
  const warns = IDE_INTEL.items.length - errs;
  el.classList.toggle('hidden', !IDE_INTEL.open && !IDE_INTEL.items.length);
  el.textContent = '✖ ' + errs + '  ⚠ ' + warns;
  el.classList.toggle('has-err', errs > 0);
}
function ideIntelClear(rel) {
  const M = state.ideMonaco;
  const model = state.ideModels[rel];
  if (M && model) { try { M.editor.setModelMarkers(model, 'gm-lsp', []); } catch (e) { /* 忽略 */ } }
  if (IDE_INTEL.file === rel) {
    IDE_INTEL.items = [];
    IDE_INTEL.symbols = [];
    ideIntelUpdateBadge();
  }
}
async function ideIntelDiagnose(rel) {
  if (!rel || !ideLspEligible(rel) || !state.ideEditor) return;
  IDE_INTEL.loading = true;
  if (IDE_INTEL.open && IDE_INTEL.tab === 'problems') ideIntelRender();
  let r = null;
  try {
    r = await api('/api/ide/lsp/diagnostics', { session_id: state.sessions.current, path: rel });
  } catch (e) {
    IDE_INTEL.loading = false;
    if (state.ideOpen === rel && IDE_INTEL.open) ideIntelRender();
    return;                              // 后端不可达：静默，别打断编辑
  }
  IDE_INTEL.loading = false;
  if (state.ideOpen !== rel) return;     // 期间切了文件：这次结果作废
  if (!r || !r.ok) {
    IDE_INTEL.avail = false;
    IDE_INTEL.error = (r && r.error) || '语言服务不可用';
    ideIntelClear(rel);
    if (IDE_INTEL.open) ideIntelRender();
    return;
  }
  IDE_INTEL.avail = true;
  IDE_INTEL.error = '';
  IDE_INTEL.file = rel;
  IDE_INTEL.items = r.items || [];
  ideSetMarkers(rel, IDE_INTEL.items, 'gm-lsp', (it) => ({
    severity: it.severity,                       // 8 错误 / 4 警告（Monaco 自己的枚举值）
    message: it.message + (it.code ? '  [' + it.code + ']' : ''), source: 'pyright', startLineNumber: it.line + 1,
    startColumn: it.col + 1, endLineNumber: (it.endLine != null ? it.endLine : it.line) + 1,
    endColumn: Math.max(it.endCol || 0, it.col + 1) + 1,
  }));
  ideIntelUpdateBadge();
  if (IDE_INTEL.open) ideIntelRender();
}
function ideIntelSchedule(rel) {
  clearTimeout(IDE_INTEL.timer);
  IDE_INTEL.timer = setTimeout(() => ideIntelDiagnose(rel), 260);
}
/* 切文件：面板里的数据换成本文件的；Python 才排一次诊断 */
function ideIntelOnOpen(rel) {
  IDE_INTEL.file = rel || '';
  IDE_INTEL.items = [];
  IDE_INTEL.symbols = [];
  IDE_INTEL.results = [];
  ideIntelUpdateBadge();
  if (IDE_INTEL.open) {
    if (IDE_INTEL.tab === 'outline') ideIntelLoadSymbols(rel);
    else ideIntelRender();
  }
  if (ideLspEligible(rel)) ideIntelSchedule(rel);
  else if (ideMdEligible(rel)) ideMdLintSchedule(rel);
}
async function ideIntelLoadSymbols(rel) {
  // LaTeX 用正则抽章节（不编译、不依赖语言服务）
  if (rel && /\.tex$/i.test(rel)) {
    let t = null;
    try {
      t = await api('/api/ide/tex/outline', { session_id: state.sessions.current, path: rel });
    } catch (e) { t = null; }
    if (state.ideOpen !== rel) return;
    IDE_INTEL.symbols = (t && t.ok && t.items) || [];
    ideIntelRender();
    return;
  }
  if (!rel || !ideLspEligible(rel)) { IDE_INTEL.symbols = []; ideIntelRender(); return; }
  let r = null;
  try {
    r = await api('/api/ide/lsp/symbols', { session_id: state.sessions.current, path: rel });
  } catch (e) { r = null; }
  if (state.ideOpen !== rel) return;
  IDE_INTEL.symbols = (r && r.ok && r.items) || [];
  ideIntelRender();
}
function ideIntelToggle(tab, force) {
  const box = $('#ide-intel');
  if (!box) return;
  const want = (typeof force === 'boolean') ? force : !IDE_INTEL.open;
  // 底部面板同一时间只显示一个页签：打开问题 / 大纲时收起终端
  if (want && typeof ideTermToggle === 'function') {
    const term = $('#ide-term');
    if (term && !term.classList.contains('hidden')) ideTermToggle(false);
  }
  if (want && tab) IDE_INTEL.tab = tab;
  IDE_INTEL.open = want;
  box.classList.toggle('hidden', !want);
  if (want) {
    if (IDE_INTEL.tab === 'outline') ideIntelLoadSymbols(state.ideOpen);
    else ideIntelRender();
  }
  ideIntelUpdateBadge();
}
function ideIntelRender() {
  const body = $('#ide-intel-body');
  if (!body) return;
  $$('#ide-intel .ide-intel-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.intelTab === IDE_INTEL.tab);
    if (b.dataset.intelTab === 'results') b.classList.toggle('hidden', !IDE_INTEL.results.length);
  });
  const pc = $('#ide-intel-pcount');
  if (pc) pc.textContent = IDE_INTEL.items.length ? String(IDE_INTEL.items.length) : '';
  const oc = $('#ide-intel-ocount');
  if (oc) oc.textContent = IDE_INTEL.symbols.length ? String(IDE_INTEL.symbols.length) : '';
  body.innerHTML = '';
  if (IDE_INTEL.tab === 'problems') {
    if (IDE_INTEL.loading) {
      const tip = document.createElement('div');
      tip.className = 'ide-empty';
      tip.textContent = '正在分析当前文件…（pyright）';
      body.appendChild(tip);
    }
    if (!IDE_INTEL.items.length) {
      if (IDE_INTEL.loading) return;
      body.innerHTML = '<div class="ide-empty">' + (IDE_INTEL.avail === false
        ? ('语言服务不可用：' + escapeHtml(IDE_INTEL.error || '未检测到 pyright'))
        : (ideMdEligible(state.ideOpen) ? '这个 Markdown 文件没有语法问题' : '当前文件没有错误或警告')) + '</div>';
      return;
    }
    IDE_INTEL.items.forEach((it) => {
      const row = document.createElement('div');
      row.className = 'ide-intel-row ' + (it.severity === 8 ? 'err' : 'warn');
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      row.setAttribute('aria-label', '定位问题：第 ' + (it.line + 1) + ' 行 ' + String(it.message || '').slice(0, 60));
      const where = (it.file && it.file !== IDE_INTEL.file) ? (it.file + ' · ') : '';
      row.innerHTML = '<span class="ide-intel-ico">' + (it.severity === 8 ? '✖' : '⚠') + '</span>'
        + '<span class="ide-intel-text">' + escapeHtml(it.message) + '</span>'
        + '<span class="ide-intel-meta">' + (it.code ? escapeHtml(it.code) + ' · ' : '')
        + escapeHtml(where) + 'L' + (it.line + 1) + '</span>';
      row.onclick = () => ideIntelOpenLocation(it.file || IDE_INTEL.file || state.ideOpen, it.line + 1, (it.col || 0) + 1);
      row.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); }
      };
      body.appendChild(row);
    });
    return;
  }
  if (IDE_INTEL.tab === 'outline') {
    if (!IDE_INTEL.symbols.length) {
      body.innerHTML = '<div class="ide-empty">' + (ideLspEligible(state.ideOpen)
        ? '没有符号（空文件，或语言服务还没分析完）'
        : (ideLspEnabled() ? '只有 Python 文件支持大纲' : '语言服务已在设置中关闭')) + '</div>';
      return;
    }
    IDE_INTEL.symbols.forEach((s) => {
      const row = document.createElement('div');
      row.className = 'ide-intel-row';
      row.style.paddingLeft = (10 + (s.depth || 0) * 14) + 'px';
      row.innerHTML = '<span class="ide-intel-text">' + escapeHtml(s.name || '')
        + (s.detail ? ' <span class="ide-intel-meta">' + escapeHtml(s.detail) + '</span>' : '')
        + '</span><span class="ide-intel-meta">L' + (s.line || 0) + '</span>';
      row.onclick = () => ideIntelOpenLocation(state.ideOpen, s.line, 1);
      body.appendChild(row);
    });
    return;
  }
  // results：定义 / 引用
  if (!IDE_INTEL.results.length) {
    body.innerHTML = '<div class="ide-empty">没有结果</div>';
    return;
  }
  IDE_INTEL.results.forEach((r) => {
    const row = document.createElement('div');
    row.className = 'ide-intel-row';
    row.innerHTML = '<span class="ide-intel-text">' + escapeHtml(r.label) + '</span>'
      + '<span class="ide-intel-meta">' + escapeHtml(r.meta || '') + '</span>';
    row.onclick = () => ideIntelOpenLocation(r.path, r.line, r.col);
    body.appendChild(row);
  });
}
async function ideIntelOpenLocation(rel, line, col) {
  if (!rel) return;
  if (state.ideOpen !== rel || !state.ideModels[rel]) await openIdeFile(rel);
  if (state.ideOpen !== rel) return;
  const ed = state.ideEditor;
  if (!ed) return;
  const n = Math.max(1, parseInt(line, 10) || 1);
  const c = Math.max(1, parseInt(col, 10) || 1);
  ed.setPosition({ lineNumber: n, column: c });
  ed.revealLineInCenter(n);
  ed.focus();
}
async function ideIntelGoto(kind) {
  const rel = state.ideOpen;
  if (!rel) return;
  if (!ideLspEligible(rel)) return toast('只有 Python 文件支持语言跳转');
  const pos = state.ideEditor && state.ideEditor.getPosition();
  if (!pos) return;
  let r = null;
  try {
    r = await api('/api/ide/lsp/goto', {
      session_id: state.sessions.current, path: rel, kind: kind, line: pos.lineNumber, col: pos.column,
    });
  } catch (e) { return toast('跳转失败：' + e); }
  if (!r) return;
  if (!r.ok) return toast(r.error || '语言服务不可用');
  const items = r.items || [];
  if (!items.length) return toast(kind === 'references' ? '没有找到引用' : '没有找到定义');
  if (kind !== 'references' && items.length === 1) return ideIntelOpenLocation(items[0].path, items[0].line, items[0].col);
  IDE_INTEL.results = items.map((x) => ({
    label: String(x.path || '').split('/').pop() + ':' + x.line, meta: x.path, path: x.path, line: x.line, col: x.col,
  }));
  ideIntelToggle('results', true);
}
async function ideRenameSymbol() {
  const rel = state.ideOpen;
  if (!rel) return;
  if (!ideLspEligible(rel)) return toast('只有 Python 文件支持重命名');
  const ed = state.ideEditor;
  const pos = ed && ed.getPosition();
  const model = ed && ed.getModel();
  if (!pos || !model) return;
  const word = model.getWordAtPosition(pos);
  if (!word) return toast('把光标放到要重命名的符号上');
  const name = await appPrompt('把「' + word.word + '」重命名为：', word.word);
  if (!name || name === word.word) return;
  const base = { session_id: state.sessions.current, path: rel, line: pos.lineNumber, col: pos.column, new_name: name };
  let plan = null;
  try { plan = await api('/api/ide/lsp/rename', base); }
  catch (e) { return toast('重命名失败：' + e); }
  if (!plan || !plan.ok) return toast((plan && plan.error) || '没有拿到重命名方案');
  const files = (plan.files || []).map((f) => f.path);
  const dirty = files.filter((p) => state.ideDirtyMap[p]);
  ideConfirm('重命名符号', '将修改 ' + files.length + ' 个文件：\n' + files.slice(0, 12).join('\n')
      + (files.length > 12 ? '\n…' : '')
      + (dirty.length ? '\n（其中 ' + dirty.length + ' 个已打开文件有未保存修改，不会自动重载）' : ''), '应用', async () => {
      let done = null;
      try { done = await api('/api/ide/lsp/rename', Object.assign({ apply: true }, base)); }
      catch (e) { return toast('写入失败：' + e); }
      if (!done || !done.ok) return toast((done && done.error) || '写入失败');
      await ideReloadFiles(done.files || []);
      toast('已重命名，影响 ' + (done.count || 0) + ' 个文件（可在 AI 变更里撤销）');
      ideIntelSchedule(state.ideOpen);
    });
}
/* 重命名会改多个文件：把已打开的那些模型作废再重新载入，避免编辑器里还是旧内容。
   有未保存改动的文件默认跳过（保留用户的编辑），需要强制重载时传 { force: true }。 */
async function ideReloadFiles(list, opts) {
  const force = !!(opts && opts.force);
  const groups = ideGroupsInit();
  const kept = [];
  const targets = [];
  (list || []).forEach((rel) => {
    if (state.ideDirtyMap[rel] && !force) { kept.push(rel); return; }
    targets.push(rel);
    // 先从两个分组的编辑器上摘下来，再释放 model，避免编辑器继续引用已 dispose 的对象
    Object.keys(groups).forEach((k) => {
      const ed = groups[k].editor;
      if (ed && ed.getModel() === state.ideModels[rel]) { try { ed.setModel(null); } catch (e) { /* 忽略 */ } }
    });
    if (state.ideModels[rel]) {
      try { state.ideModels[rel].dispose(); } catch (e) { /* 忽略 */ }
      delete state.ideModels[rel];
    }
    delete state.ideCache[rel];
    state.ideDirtyMap[rel] = false;
  });
  if (kept.length) toast('已保留 ' + kept.length + ' 个有未保存修改的文件，未重新载入', 'error');
  const prevActive = state.ideActiveGroup;
  const prevEd = groups[prevActive] && groups[prevActive].editor;
  const hadFocus = !!(prevEd && typeof prevEd.hasTextFocus === 'function' && prevEd.hasTextFocus());
  for (const rel of targets) {
    const openIn = Object.keys(groups).map((k) => groups[k]).filter((g) => g.open === rel);
    for (const g of openIn) {
      if (state.ideActiveGroup !== g.id) ideSetActiveGroup(g.id);
      g.tabs = (g.tabs || []).filter((x) => x !== rel);
      await openIdeFile(rel, { pin: true });
    }
  }
  if (state.ideActiveGroup !== prevActive) ideSetActiveGroup(prevActive);
  if (hadFocus && prevEd) { try { prevEd.focus(); } catch (e) { /* 忽略 */ } }
  loadIdeTree();
}
/* 磁盘被外部改了（时间线回滚 / git 切换分支）：把打开的文件重新读一遍。
   有未保存改动的标签跳过，避免把用户正在写的丢掉。 */
async function ideReloadAll() {
  if (state.uiMode !== 'ide' || !state.ideMonaco) return;
  const groups = ideGroupsInit();
  const list = [];
  Object.keys(groups).forEach((k) => {
    (groups[k].tabs || []).forEach((rel) => { if (!list.includes(rel)) list.push(rel); });
  });
  const cur = state.ideOpen;
  const reload = list.filter((rel) => !state.ideDirtyMap[rel]);
  // 先重读内容到缓存（标签不删，切回去时直接从缓存建模型）
  for (const rel of reload) {
    try {
      const r = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel });
      if (r && r.ok) state.ideCache[rel] = { text: r.text || '', enc: r.encoding || '', mtime: Number(r.mtime) || 0 };
    } catch (e) { /* 读不到就保留旧缓存 */ }
    Object.keys(groups).forEach((k) => {
      const ed = groups[k].editor;
      if (ed && ed.getModel() === state.ideModels[rel]) { try { ed.setModel(null); } catch (e) { /* 忽略 */ } }
    });
    if (state.ideModels[rel]) {
      try { state.ideModels[rel].dispose(); } catch (e) { /* 忽略 */ }
      delete state.ideModels[rel];
    }
  }
  const prevActive = state.ideActiveGroup;
  const prevEd = groups[prevActive] && groups[prevActive].editor;
  const hadFocus = !!(prevEd && typeof prevEd.hasTextFocus === 'function' && prevEd.hasTextFocus());
  Object.keys(groups).forEach((k) => {
    const g = groups[k];
    if (!g.open || reload.indexOf(g.open) < 0) return;
    if (state.ideActiveGroup !== g.id) ideSetActiveGroup(g.id);
    ideActivate(g.open);
  });
  if (state.ideActiveGroup !== prevActive) ideSetActiveGroup(prevActive);
  if (hadFocus && prevEd) { try { prevEd.focus(); } catch (e) { /* 忽略 */ } }
  loadIdeTree();
  if (cur && reload.indexOf(cur) >= 0) ideIntelSchedule(cur);
}
/* 当前编辑器选区 → 一条 `#code` 上下文（供对话输入框的 # 菜单使用） */
function ideCurrentCodeRef() {
  if (state.uiMode !== 'ide' || !state.ideOpen || !state.ideEditor) return null;
  const ed = state.ideEditor;
  const model = ed.getModel();
  const sel = ed.getSelection();
  if (!model || !sel || sel.isEmpty()) return null;
  const text = model.getValueInRange(sel);
  if (!text || !text.trim()) return null;
  return {
    type: 'code', path: state.ideOpen, start: sel.startLineNumber, end: sel.endLineNumber, text: text,
  };
}
/* ---------------- 内联编辑（Ctrl+I） ----------------
   选中一段代码 → 一句要求 → 先展示草稿 / diff（生成中可取消，失败可重试）
   → 用户点「应用替换」才写进缓冲区；应用后 Ctrl+Z / toast 撤销一步回到原样。 */
const IDE_INLINE = {
  active: false, rel: '', model: null, range: null, oldText: '', newText: '',
  instruction: '', controller: null, busy: false, error: '',
};
function ideInlineEl(id) { return document.getElementById(id); }
function ideInlineHost() {
  const box = ideInlineEl('ide-ai-draft');
  const wrap = typeof ideActiveWrap === 'function' ? ideActiveWrap() : null;
  if (box && wrap && box.parentElement !== wrap) wrap.appendChild(box);
  return box;
}
function ideAiDraftDiffHtml(oldText, newText) {
  const oldLines = String(oldText || '').split(/\r?\n/);
  const newLines = String(newText || '').split(/\r?\n/);
  const cap = (arr) => arr.length > 160 ? arr.slice(0, 160).concat(['…（其余 ' + (arr.length - 160) + ' 行已省略）']) : arr;
  const del = cap(oldLines).map((l) => '<div class="ai-del">- ' + escapeHtml(l) + '</div>').join('');
  const add = cap(newLines).map((l) => '<div class="ai-add">+ ' + escapeHtml(l) + '</div>').join('');
  return '<div class="ai-hint">原选区（' + oldLines.length + ' 行）</div>' + del
    + '<div class="ai-hint">AI 改写（' + newLines.length + ' 行）</div>' + add;
}
/* Phase 4：内联草稿保留轻量 DOM，但差异由 DiffService 的 DiffDocument（词级 segments）驱动。 */
function ideAiDraftSegHtml(text, segments) {
  if (!Array.isArray(segments) || !segments.length) return escapeHtml(text || '');
  let out = '';
  segments.forEach((s) => {
    const t = escapeHtml(s.text || '');
    if (s.kind === 'del') out += '<span class="ai-seg-del">' + t + '</span>';
    else if (s.kind === 'add') out += '<span class="ai-seg-add">' + t + '</span>';
    else out += t;
  });
  return out || escapeHtml(text || '');
}
function ideAiDraftDiffFromDoc(doc) {
  const built = (window.GMIDE && GMIDE.diff && GMIDE.diff.rowsFromDoc)
    ? GMIDE.diff.rowsFromDoc(doc || {}) : { rows: [] };
  const rows = built.rows || [];
  const cap = rows.length > 160 ? rows.slice(0, 160).concat([{ kind: 'gap', text: '…（其余 ' + (rows.length - 160) + ' 行已省略）' }]) : rows;
  const html = cap.map((row) => {
    if (row.kind === 'gap') return '<div class="ai-hint">' + escapeHtml(row.text || '') + '</div>';
    if (row.kind === 'del') {
      return '<div class="ai-del">- ' + ideAiDraftSegHtml(row.text, row.segments) + '</div>';
    }
    if (row.kind === 'add') {
      return '<div class="ai-add">+ ' + ideAiDraftSegHtml(row.text, row.segments) + '</div>';
    }
    return '<div class="ai-hint">  ' + escapeHtml(row.text || '') + '</div>';
  }).join('');
  return '<div class="ai-hint">行级差异（词级高亮）</div>' + html;
}
async function ideAiDraftRenderDiff() {
  const st = IDE_INLINE;
  const oldText = st.oldText;
  const newText = st.newText;
  const rel = st.rel;
  let doc = null;
  try {
    const r = await api('/api/diff/text', { old_text: oldText, new_text: newText, path: rel, context: 3 });
    if (r && r.ok && r.document) doc = r.document;
  } catch (e) {
    doc = null;
  }
  if (!st.active || st.oldText !== oldText || st.newText !== newText) return;
  ideAiDraftPaint({
    stateText: '草稿就绪 · 确认后才会写入编辑器', stateClass: '',
    diffHtml: doc ? ideAiDraftDiffFromDoc(doc) : ideAiDraftDiffHtml(oldText, newText),
    showApply: true, showRetry: false,
  });
}
function ideAiDraftPaint(opt) {
  const box = ideInlineHost();
  if (!box) return;
  box.classList.remove('hidden');
  const stateEl = ideInlineEl('ide-ai-draft-state');
  if (stateEl) {
    stateEl.textContent = opt.stateText || '';
    stateEl.className = 'ide-ai-draft-state' + (opt.stateClass ? ' ' + opt.stateClass : '');
  }
  const diff = ideInlineEl('ide-ai-draft-diff');
  if (diff) diff.innerHTML = opt.diffHtml || '';
  const apply = ideInlineEl('ide-ai-draft-apply');
  const retry = ideInlineEl('ide-ai-draft-retry');
  if (apply) apply.classList.toggle('hidden', !opt.showApply);
  if (retry) retry.classList.toggle('hidden', !opt.showRetry);
}
function ideAiDraftShowBusy() {
  ideAiDraftPaint({
    stateText: '生成中…（Esc 取消）', stateClass: '',
    diffHtml: '<div class="ai-hint">正在生成改写草稿，确认前不会改动你的代码…</div>',
    showApply: false, showRetry: false,
  });
}
function ideAiDraftShowResult() {
  ideAiDraftPaint({
    stateText: '草稿就绪 · 确认后才会写入编辑器', stateClass: '',
    diffHtml: '<div class="ai-hint">正在计算差异…</div>',
    showApply: false, showRetry: false,
  });
  void ideAiDraftRenderDiff();
}
function ideAiDraftShowError(msg) {
  ideAiDraftPaint({
    stateText: msg || '改写失败', stateClass: 'error',
    diffHtml: '<div class="ai-hint">没有改动代码。可点「重试」重新请求，或按 Esc 取消。</div>',
    showApply: false, showRetry: true,
  });
}
function ideAiDraftHide() {
  const st = IDE_INLINE;
  const ctrl = st.controller;
  st.controller = null;
  if (ctrl) { try { ctrl.abort(); } catch (e) { /* 忽略 */ } }
  st.active = false;
  st.busy = false;
  st.error = '';
  const box = ideInlineEl('ide-ai-draft');
  const hadFocus = !!(box && document.activeElement && box.contains(document.activeElement));
  if (box) {
    box.classList.add('hidden');
    const diff = ideInlineEl('ide-ai-draft-diff');
    if (diff) diff.innerHTML = '';
  }
  if (hadFocus && state.ideEditor && typeof state.ideEditor.focus === 'function') {
    try { state.ideEditor.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
  }
}
function ideInlineApply() {
  const st = IDE_INLINE;
  if (!st.active || st.busy || !st.newText) return;
  if (state.ideOpen !== st.rel) { ideAiDraftShowError('当前文件已切换，无法应用草稿'); return; }
  const ed = state.ideEditor && state.ideEditor.getModel() === st.model
    ? state.ideEditor : ideEditorForModel(st.model);
  if (!ed) { ideAiDraftShowError('编辑器已切换，无法应用草稿'); return; }
  let cur = '';
  try { cur = st.model.getValueInRange(st.range); } catch (e) { cur = ''; }
  if (cur !== st.oldText) { ideAiDraftShowError('选区内容已变化，请重新请求改写'); return; }
  if (st.newText === st.oldText) { toast('AI 返回内容与原选区一致'); ideAiDraftHide(); return; }
  try {
    ed.pushUndoStop();
    ed.executeEdits('gm-inline-edit', [{ range: st.range, text: st.newText, forceMoveMarkers: true }]);
    ed.pushUndoStop();
  } catch (e) {
    ideAiDraftShowError('应用失败：' + ((e && e.message) || e));
    return;
  }
  ideSetDirty(st.rel, true);
  const rel = st.rel;
  const model = st.model;
  ideAiDraftHide();
  toast('已应用 AI 改写（Ctrl+Z 可撤销）', 'success', {
    action: {
      label: '撤销', run: () => {
        const curEd = ideEditorForModel(model) || state.ideEditor;
        try { if (curEd) curEd.trigger('gm-ai-undo', 'undo', null); } catch (e) { /* 忽略 */ }
        ideSetDirty(rel, true);
      },
    },
  });
}
async function ideInlineEditRun() {
  const st = IDE_INLINE;
  if (!st.active) return;
  if (st.controller) { try { st.controller.abort(); } catch (e) { /* 忽略 */ } }
  if (state.ideOpen !== st.rel) { st.busy = false; ideAiDraftShowError('当前文件已切换，请重新请求改写'); return; }
  let cur = '';
  try { cur = st.model.getValueInRange(st.range); } catch (e) { cur = ''; }
  if (cur !== st.oldText) { st.busy = false; ideAiDraftShowError('选区内容已变化，请重新请求改写'); return; }
  const ctrl = new AbortController();
  st.controller = ctrl;
  st.busy = true;
  st.error = '';
  ideAiDraftShowBusy();
  const full = st.model.getValue();
  const startOff = st.model.getOffsetAt(st.range.getStartPosition());
  const endOff = st.model.getOffsetAt(st.range.getEndPosition());
  let r = null;
  try {
    r = await api('/api/ide/inline_edit', {
      session_id: state.sessions.current, path: st.rel, language: st.model.getLanguageId(), selection: st.oldText,
      before: full.slice(Math.max(0, startOff - 4000), startOff), after: full.slice(endOff, endOff + 2000),
      instruction: st.instruction,
    }, { signal: ctrl.signal });
  } catch (e) {
    if (st.controller !== ctrl || !st.active) return;
    st.controller = null;
    st.busy = false;
    if (e && e.name === 'AbortError') { ideAiDraftShowError('已取消请求'); return; }
    st.error = '内联编辑失败：' + ((e && e.message) || e);
    ideAiDraftShowError(st.error);
    return;
  }
  if (st.controller !== ctrl || !st.active) return;
  st.controller = null;
  st.busy = false;
  if (!r || !r.ok) {
    st.error = (r && r.error) || '内联编辑失败';
    ideAiDraftShowError(st.error);
    return;
  }
  st.newText = String(r.text || '');
  ideAiDraftShowResult();
}
function ideAiDraftBindUI() {
  if (ideAiDraftBindUI._done) return;
  const box = document.getElementById('ide-ai-draft');
  if (!box) return;
  ideAiDraftBindUI._done = true;
  const bind = (id, fn) => {
    const el = document.getElementById(id);
    if (el) el.onclick = fn;
  };
  bind('ide-ai-draft-apply', ideInlineApply);
  bind('ide-ai-draft-cancel', ideAiDraftHide);
  bind('ide-ai-draft-close', ideAiDraftHide);
  bind('ide-ai-draft-retry', () => { if (IDE_INLINE.active && !IDE_INLINE.busy) ideInlineEditRun(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !IDE_INLINE.active) return;
    if (document.querySelector('.modal:not(.hidden)')) return;
    e.preventDefault();
    e.stopPropagation();
    ideAiDraftHide();
  }, true);
}
async function ideInlineEditAI() {
  const rel = state.ideOpen;
  const ed = state.ideEditor;
  if (!rel || !ed) return;
  const model = ed.getModel();
  const sel = ed.getSelection();
  if (!model || !sel || sel.isEmpty()) return toast('先选中要改的代码，再按 Ctrl+I');
  const chosen = model.getValueInRange(sel);
  if (!chosen.trim()) return toast('选区是空的');
  const instruction = await appPrompt('让 AI 怎么改这段代码？（例如：改成列表推导 / 加上类型注解）', '');
  if (!instruction || !instruction.trim()) return;
  if (state.ideOpen !== rel || ed.getModel() !== model) return;
  Object.assign(IDE_INLINE, {
    active: true, rel: rel, model: model, range: sel, oldText: chosen, newText: '',
    instruction: instruction.trim(), controller: null, busy: false, error: '',
  });
  ideInlineEditRun();
}
/* 选中代码 → 旁注卡片里多轮追问（只读，不改代码；要改写仍按 Ctrl+I）。
   卡片本身在 aside.js 里，这里只负责冻结选区并把位置传过去。 */
function ideInlineAsk() {
  const rel = state.ideOpen;
  const ed = state.ideEditor;
  if (!rel || !ed) return;
  const model = ed.getModel();
  const sel = ed.getSelection();
  if (!model || !sel || sel.isEmpty()) return toast('先选中要问的代码');
  const chosen = model.getValueInRange(sel);
  if (!chosen.trim()) return toast('选区是空的');
  if (typeof window.asideOpenCode !== 'function') return toast('旁注组件还没加载');
  const full = model.getValue();
  const startOff = model.getOffsetAt(sel.getStartPosition());
  const endOff = model.getOffsetAt(sel.getEndPosition());
  let rect = null;
  const dom = ed.getDomNode && ed.getDomNode();
  const pos = ed.getScrolledVisiblePosition && ed.getScrolledVisiblePosition(sel.getStartPosition());
  if (dom && pos) {
    const box = dom.getBoundingClientRect();
    rect = {
      left: box.left + pos.left, top: box.top + pos.top, bottom: box.top + pos.top + (pos.height || 20),
      right: box.left + pos.left + 260,
    };
  }
  window.asideOpenCode({
    path: rel, language: model.getLanguageId(), text: chosen, before: full.slice(Math.max(0, startOff - 4000), startOff),
    after: full.slice(endOff, endOff + 2000), startLine: sel.startLineNumber, endLine: sel.endLineNumber,
  }, rect);
}
/* ---------------- Markdown 语法纠错（IDE 侧） ----------------
   规则引擎和笔记共用 web/mdlint.js；这里只做三件事：
     1. 打字 / 打开 / 保存后节流跑检查
     2. 结果写进 Monaco markers（波浪线 + 悬停说明）
     3. 同一份结果喂给「问题」面板（与 pyright 分流，互不覆盖）
   不受笔记的纠错开关影响：只要打开的是 .md 就一直检查。 */
const IDE_MD_LINT = { timer: 0 };
function ideMdLintSchedule(rel) {
  clearTimeout(IDE_MD_LINT.timer);
  const target = rel || state.ideOpen;
  if (!target || !ideMdEligible(target)) return;
  IDE_MD_LINT.timer = setTimeout(() => ideMdLint(target), 300);
}
function ideMdLint(rel) {
  const M = state.ideMonaco;
  const model = rel && state.ideModels[rel];
  if (!M || !model || !window.MDLint || !ideMdEligible(rel)) return;
  if (state.ideOpen !== rel) return;
  const items = MDLint.lint(model.getValue(), {});
  ideSetMarkers(rel, items, 'markdown', (it) => {
    const col = Math.max(1, it.col || 1);
    return {
      severity: it.severity === 'error' ? 8 : (it.severity === 'info' ? 1 : 4),
      message: it.message + (it.rule ? '  [' + it.rule + ']' : ''), source: 'markdown', code: it.rule || '',
      startLineNumber: it.line + 1, startColumn: col, endLineNumber: (it.endLine != null ? it.endLine : it.line) + 1,
      endColumn: Math.max(col + 1, it.endCol || (col + 1)),
    };
  });
  IDE_INTEL.file = rel;
  IDE_INTEL.avail = true;
  IDE_INTEL.error = '';
  IDE_INTEL.items = items.map((it) => ({
    severity: it.severity === 'error' ? 8 : 4, message: it.message, code: it.rule, file: rel, line: it.line,
    col: Math.max(0, (it.col || 1) - 1), fixable: !!it.fix,
  }));
  ideIntelUpdateBadge();
  if (IDE_INTEL.open) ideIntelRender();
}
function ideMdFixAll() {
  const rel = state.ideOpen;
  const ed = state.ideEditor;
  const model = rel && state.ideModels[rel];
  if (!rel || !model || !ideMdEligible(rel)) return toast('先打开一个 Markdown 文件');
  if (!window.MDLint) return;
  const fixable = MDLint.lint(model.getValue(), {}).filter((x) => x.fix);
  if (!fixable.length) return toast('没有可自动修正的问题');
  const r = MDLint.fixAll(model.getValue(), fixable);
  if (!r || r.text === model.getValue()) return toast('没有可自动修正的问题');
  try {
    // executeEdits 保留撤销栈：Ctrl+Z 能一步撤回整次修正
    ed.pushUndoStop();
    ed.executeEdits('md-lint', [{ range: model.getFullModelRange(), text: r.text }]);
    ed.pushUndoStop();
  } catch (e) {
    model.setValue(r.text);
  }
  ideSetDirty(rel, true);
  ideMdLintSchedule(rel);
  toast('已修正 ' + r.fixed + ' 处');
}
/* ---------------- LaTeX 编译 ----------------
   和 VS Code 的 LaTeX Workshop 同一个模型：只调用本机已有的 latexmk / xelatex，
   我们只负责「探测 → 调起 → 解析日志 → 回填问题面板」。
   编译前自动保存（编译器读的是磁盘）；成功后用临时静态服务把 PDF 嵌进预览面板。 */
function ideTexEligible(rel) { return /\.tex$/i.test(String(rel || '')); }
function ideTexShowProblems(rel, errors) {
  const items = (errors || []).map((e) => {
    const ln = Math.max(1, Number(e.line) || 1);
    return {
      line: ln - 1, col: 0, endLine: ln - 1, endCol: 1, severity: 8, message: e.message || '编译错误',
      code: e.context || '', file: e.file || rel,
    };
  });
  ideToolProblems(rel, items, 'latex');
}
async function ideTexShowPdf(pdfRel) {
  if (!pdfRel) return;
  if (!window.GMIDE || !GMIDE.preview || typeof GMIDE.preview.openStaticFile !== 'function') {
    return toast('预览宿主尚未就绪');
  }
  const ok = await GMIDE.preview.openStaticFile(pdfRel, { reload: true });
  if (!ok) return;
}
/** 运行编辑器外部工具任务：统一任务中心、取消信号、忙态与请求失败 / 取消提示。
    返回 { r, T, taskId, retry }；取消或请求异常返回 null。 */
async function ideRunToolTask(opts) {
  const T = (window.GMIDE && GMIDE.tasks) ? GMIDE.tasks : null;
  const ctrl = new AbortController();
  const retry = () => { opts.run(); };
  const busyBtn = opts.busy ? $('#ide-run-btn') : null;
  if (busyBtn) busyBtn.classList.add('busy');
  const taskId = T ? T.start(Object.assign({
    id: opts.id, kind: opts.kind, label: opts.label, detail: String(opts.rel).split('/').pop(),
    cancel: () => { try { ctrl.abort(); } catch (e) { /* 忽略 */ } },
    retry: retry,
  }, opts.focus ? { focus: opts.focus } : {})) : '';
  let r = null;
  try {
    r = await api(opts.url, { session_id: state.sessions.current, path: opts.rel }, { signal: ctrl.signal });
  } catch (e) {
    if (busyBtn) busyBtn.classList.remove('busy');
    const cancelled = ctrl.signal.aborted || (e && e.name === 'AbortError');
    if (T) T.finish(taskId, { state: 'error', error: cancelled ? '已取消' : String((e && e.message) || e), detail: cancelled ? '已取消' : '失败', retry: retry });
    if (cancelled) { toast(opts.cancelMsg); return null; }
    toast(opts.failMsg + '：' + ((e && e.message) || e), 'error', { action: { label: '重试', run: retry } });
    return null;
  }
  if (busyBtn) busyBtn.classList.remove('busy');
  return { r: r, T: T, taskId: taskId, retry: retry };
}
async function ideTexBuild() {
  const rel = state.ideOpen;
  if (!ideTexEligible(rel)) return toast('先打开一个 .tex 文件');
  if (state.ideDirtyMap[rel]) await saveIdeFile();     // 编译器读磁盘，先落盘
  if (state.ideDirtyMap[rel]) return;                  // 保存失败就别编了
  ideFlashStatus('编译中…');
  const run = await ideRunToolTask({
    id: 'tex-build', kind: 'compile', label: '编译 LaTeX', rel: rel, busy: true,
    focus: () => { ideIntelToggle('problems', true); },
    url: '/api/ide/tex/build', cancelMsg: '已取消编译', failMsg: '编译失败', run: () => ideTexBuild(),
  });
  if (!run) return;
  const { r, T, taskId, retry } = run;
  if (!r) {
    if (T) T.finish(taskId, { state: 'error', error: '没有返回结果', detail: '失败', retry: retry });
    return;
  }
  const errors = r.errors || [];
  if (errors.length) ideTexShowProblems(rel, errors);
  if (!r.ok) {
    const msg = r.error || '编译失败';
    if (T) T.finish(taskId, { state: 'error', error: msg, detail: '失败', retry: retry });
    toast(msg + (r.restored ? '（已保留上一版 PDF）' : ''), 'error', { action: { label: '重试', run: retry } });
    if (!errors.length && r.log) {
      const tail = String(r.log).trim().split('\n').pop() || '';
      ideTexShowProblems(rel, [{ message: tail.slice(0, 200) }]);
    }
    return;
  }
  const detail = (r.engine || 'latex') + ' · ' + (((r.ms || 0) / 1000).toFixed(1)) + 's';
  if (T) T.finish(taskId, { state: 'ok', detail: detail });
  toast('编译完成 · ' + detail);
  loadIdeTree();
  await ideTexShowPdf(r.pdf);
}
async function ideTexClean() {
  const rel = state.ideOpen;
  if (!ideTexEligible(rel)) return toast('先打开一个 .tex 文件');
  let r = null;
  try {
    r = await api('/api/ide/tex/clean', { session_id: state.sessions.current, path: rel });
  } catch (e) { return toast('清理失败：' + e); }
  if (!r || !r.ok) return toast((r && r.error) || '清理失败');
  toast(r.count ? ('已清理 ' + r.count + ' 个辅助文件') : '没有需要清理的辅助文件');
  loadIdeTree();
}
/* 重新打开上一次编译出的 PDF（切走文件后想再看一眼） */
async function ideTexOpenPdf() {
  const rel = state.ideOpen;
  if (!ideTexEligible(rel)) return toast('先打开一个 .tex 文件');
  const pdf = String(rel).replace(/\.tex$/i, '.pdf');
  await ideTexShowPdf(pdf);
}
/* ---------------- Python / C：运行、构建、格式化 ----------------
   同样是「调本机工具」：python 直接跑；C 用 gcc 编译成同名 exe 再跑。
   跑在集成终端里（stdin 可用、能交互），不是在后台偷偷执行。 */
function idePyEligible(rel) { return /\.py$/i.test(String(rel || '')); }
function ideCEligible(rel) { return /\.(c|cc|cpp|cxx)$/i.test(String(rel || '')); }
function ideQuote(rel) { return '"' + String(rel).replace(/"/g, '\\"') + '"'; }
/* 拼沙箱内的绝对路径：终端是持久 shell，用户可能 cd 过，
   用相对路径跑程序会在别的目录下找不到文件。 */
function ideAbsPath(rel) {
  const s = (typeof curSession === 'function') ? curSession() : null;
  const root = (s && s.sandbox) ? String(s.sandbox) : '';
  if (!root) return String(rel);
  const sep = root.indexOf('\\') >= 0 ? '\\' : '/';
  return root.replace(/[\\/]+$/, '') + sep + String(rel).replace(/[\\/]+/g, sep);
}
async function ideRunInTerminal(cmd) {
  ideTermToggle(true);
  for (let i = 0; i < 40; i++) {               // 等 PTY 就绪（最多 6 秒）
    if (typeof ideTermState !== 'undefined' && ideTermState && ideTermState.alive) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  ideTermSend(cmd + '\r');
}
/* 统一的 Monaco markers 写入（LSP / Markdown lint / 外部工具共用）。 */
function ideSetMarkers(rel, items, owner, mapFn) {
  const M = state.ideMonaco;
  const model = rel && state.ideModels[rel];
  if (!M || !model) return;
  try { M.editor.setModelMarkers(model, owner, (items || []).map(mapFn)); } catch (e) { /* 忽略 */ }
}
/* 工具输出 → 问题面板 + 波浪线（ruff / gcc / latex 共用） */
function ideToolProblems(rel, items, engine) {
  IDE_INTEL.file = rel;
  IDE_INTEL.items = items || [];
  IDE_INTEL.avail = true;
  ideSetMarkers(rel, IDE_INTEL.items.filter((it) => !it.file || it.file === rel), 'gm-' + (engine || 'tool'), (it) => ({
    severity: it.severity || 8, message: (it.message || '') + (it.code ? '  ' + it.code : ''), source: engine || 'tool',
    startLineNumber: (it.line || 0) + 1, startColumn: (it.col || 0) + 1,
    endLineNumber: ((it.endLine != null ? it.endLine : it.line) || 0) + 1,
    endColumn: Math.max(it.endCol || 0, (it.col || 0) + 1) + 1,
  }));
  ideIntelToggle('problems', true);
}
async function ideRunPython() {
  const rel = state.ideOpen;
  if (!idePyEligible(rel)) return toast('先打开一个 .py 文件');
  if (state.ideDirtyMap[rel]) await saveIdeFile();
  if (state.ideDirtyMap[rel]) return;          // 保存失败就别跑
  const T = (window.GMIDE && GMIDE.tasks) ? GMIDE.tasks : null;
  const taskId = T ? T.start({
    id: 'py-run', kind: 'run', label: '运行 Python', detail: String(rel).split('/').pop(),
    focus: () => { if (typeof ideTermToggle === 'function') ideTermToggle(true); },
  }) : '';
  await ideRunInTerminal('python ' + ideQuote(ideAbsPath(rel)));
  if (T) T.finish(taskId, { state: 'ok', detail: '已发送到终端' });
}
async function ideCCheck(rel) {
  if (!ideCEligible(rel)) return;
  let r = null;
  try {
    r = await api('/api/ide/c/check', { session_id: state.sessions.current, path: rel });
  } catch (e) { return; }
  if (state.ideOpen !== rel) return;
  if (!r || !r.ok) return;                     // 没装 gcc 时静默，不打扰编辑
  ideToolProblems(rel, r.items || [], 'gcc');
}
async function ideBuildC() {
  const rel = state.ideOpen;
  if (!ideCEligible(rel)) return toast('先打开一个 .c / .cpp 文件');
  if (state.ideDirtyMap[rel]) await saveIdeFile();
  if (state.ideDirtyMap[rel]) return;
  ideFlashStatus('编译中…');
  const run = await ideRunToolTask({
    id: 'c-build', kind: 'compile', label: '构建 C/C++', rel: rel, busy: true,
    focus: () => { ideIntelToggle('problems', true); },
    url: '/api/ide/c/build', cancelMsg: '已取消构建', failMsg: '构建失败', run: () => ideBuildC(),
  });
  if (!run) return;
  const { r, T, taskId, retry } = run;
  if (!r) {
    if (T) T.finish(taskId, { state: 'error', error: '没有返回结果', detail: '失败', retry: retry });
    return;
  }
  if (r.errors && r.errors.length) ideToolProblems(rel, r.errors, 'gcc');
  if (!r.ok) {
    const msg = r.error || '构建失败';
    if (T) T.finish(taskId, { state: 'error', error: msg, detail: '失败', retry: retry });
    return toast(msg, 'error', { action: { label: '重试', run: retry } });
  }
  const exe = String(r.exe || '').split(/[\\/]/).pop() || String(r.exe || '');
  if (T) T.finish(taskId, { state: 'ok', detail: exe ? ('已生成 ' + exe) : '完成' });
  toast('构建成功 · ' + r.exe);
  loadIdeTree();
  await ideRunInTerminal(ideQuote(ideAbsPath(r.exe)));
}
async function ideRuffCheck() {
  const rel = state.ideOpen;
  if (!idePyEligible(rel)) return toast('先打开一个 .py 文件');
  const run = await ideRunToolTask({
    id: 'ruff', kind: 'check', label: 'ruff 检查', rel: rel,
    focus: () => { ideIntelToggle('problems', true); },
    url: '/api/ide/py/lint', cancelMsg: '已取消 ruff 检查', failMsg: '检查失败', run: () => ideRuffCheck(),
  });
  if (!run) return;
  const { r, T, taskId, retry } = run;
  if (!r || !r.ok) {
    const msg = (r && r.error) || '检查失败';
    if (T) T.finish(taskId, { state: 'error', error: msg, detail: '失败', retry: retry });
    return toast(msg, 'error', { action: { label: '重试', run: retry } });
  }
  ideToolProblems(rel, r.items || [], 'ruff');
  const count = (r.items || []).length;
  if (T) T.finish(taskId, { state: 'ok', detail: count ? ('发现 ' + count + ' 个问题') : '没有问题' });
  toast(count ? ('ruff 发现 ' + count + ' 个问题') : 'ruff 没有发现问题');
}
async function ideFormatDoc() {
  const rel = state.ideOpen;
  if (!rel) return;
  if (state.ideDirtyMap[rel]) await saveIdeFile();
  const run = await ideRunToolTask({
    id: 'format', kind: 'format', label: '格式化文档', rel: rel,
    url: '/api/ide/format', cancelMsg: '已取消格式化', failMsg: '格式化失败', run: () => ideFormatDoc(),
  });
  if (!run) return;
  const { r, T, taskId, retry } = run;
  if (!r || !r.ok) {
    const msg = (r && r.error) || '格式化失败';
    if (T) T.finish(taskId, { state: 'error', error: msg, detail: '失败', retry: retry });
    return toast(msg, 'error', { action: { label: '重试', run: retry } });
  }
  await ideReloadFiles([rel]);                 // 磁盘已变，重读
  if (T) T.finish(taskId, { state: 'ok', detail: r.note || '已格式化' });
  toast(r.note || '已格式化');
}
function ideRunCurrent() {
  const rel = state.ideOpen;
  if (ideTexEligible(rel)) return ideTexBuild();
  if (idePyEligible(rel)) return ideRunPython();
  if (ideCEligible(rel)) return ideBuildC();
  toast('这个文件类型不支持运行');
}
function ideIntelBindUI() {
  $$('#ide-intel .ide-intel-tab').forEach((b) => {
    b.onclick = () => {
      IDE_INTEL.tab = b.dataset.intelTab;
      if (IDE_INTEL.tab === 'outline') ideIntelLoadSymbols(state.ideOpen);
      else ideIntelRender();
      ideIntelUpdateBadge();
    };
  });
  const x = $('#ide-intel-close');
  if (x) x.onclick = () => ideIntelToggle(null, false);
  const chip = $('#ide-status-problems');
  if (chip) chip.onclick = () => ideIntelToggle('problems', true);
}
/* Monaco 快捷键 / 右键菜单：定义 F12、引用 Shift+F12、重命名 F2、大纲 Ctrl+Shift+O、问题 Ctrl+Shift+M */
/* 悬停文档：后端一直有 /api/ide/lsp/hover，前端此前没有接入。
   只对 Python 注册，避免其它语言每次悬停都发一次注定失败的请求。 */
function ideIntelBindHover(M) {
  if (!M || M.__gmHoverBound) return;
  M.__gmHoverBound = true;
  M.languages.registerHoverProvider('python', {
    provideHover: async (model, position) => {
      if (!ideLspEnabled()) return null;
      const rel = state.ideOpen;
      if (!rel || state.ideModels[rel] !== model) return null;
      const word = model.getWordAtPosition(position);
      try {
        const r = await api('/api/ide/lsp/hover', {
          session_id: state.sessions.current, path: rel, line: position.lineNumber, col: position.column,
          symbol: word ? word.word : '',
        });
        const text = String((r && r.text) || '').trim();
        if (!r || !r.ok || !text) return null;
        return { contents: [{ value: text }] };
      } catch (e) {
        return null;                    // 语言服务不可用：静默降级
      }
    },
  });
}
function ideIntelBindKeys(ed, M) {
  if (!ed || !M || ed._gmIntelBound) return;
  ed._gmIntelBound = true;
  const add = (id, label, keys, run, order) => ed.addAction({
    id: id, label: label, keybindings: keys, contextMenuGroupId: 'navigation', contextMenuOrder: order || 1.5, run: run,
  });
  add('gm.gotoDef', '转到定义', [M.KeyCode.F12], () => { ideIntelGoto('definition'); }, 1);
  add('gm.gotoRefs', '查找引用', [M.KeyMod.Shift | M.KeyCode.F12], () => { ideIntelGoto('references'); }, 2);
  add('gm.renameSymbol', '重命名符号', [M.KeyCode.F2], () => { ideRenameSymbol(); }, 3);
  add('gm.outline', '文件大纲', [M.KeyMod.CtrlCmd | M.KeyMod.Shift | M.KeyCode.KeyO],
      () => { ideIntelToggle('outline', true); }, 4);
  add('gm.problems', '问题面板', [M.KeyMod.CtrlCmd | M.KeyMod.Shift | M.KeyCode.KeyM],
      () => { ideIntelToggle('problems'); }, 5);
  add('gm.inlineEdit', 'AI 改写选中代码', [M.KeyMod.CtrlCmd | M.KeyCode.KeyI], () => { ideInlineEditAI(); }, 0);
  add('gm.inlineAsk', 'AI 问问选中代码', [M.KeyMod.CtrlCmd | M.KeyMod.Alt | M.KeyCode.KeyI], () => { ideInlineAsk(); }, 0.5);
  add('gm.mdPreview', 'Markdown 预览', [M.KeyMod.CtrlCmd | M.KeyMod.Shift | M.KeyCode.KeyV], () => { ideMdToggle(); }, 6);
  add('gm.htmlPreview', 'HTML 预览', [M.KeyMod.CtrlCmd | M.KeyMod.Alt | M.KeyCode.KeyV], () => { idePreviewPreviewHtml(); }, 6);
  add('gm.texBuild', '编译 LaTeX', [M.KeyMod.CtrlCmd | M.KeyMod.Alt | M.KeyCode.KeyB], () => { ideTexBuild(); }, 7);
  add('gm.runFile', '运行 / 编译并运行', [M.KeyMod.CtrlCmd | M.KeyMod.Alt | M.KeyCode.KeyR], () => { ideRunCurrent(); }, 8);
  add('gm.formatDoc', '格式化文档', [M.KeyMod.Shift | M.KeyMod.Alt | M.KeyCode.KeyF], () => { ideFormatDoc(); }, 9);
  add('gm.addAnno', '添加批注', [M.KeyMod.CtrlCmd | M.KeyMod.Alt | M.KeyCode.KeyM], () => { ideAnnoAdd(); }, 10);
}
// 高亮目录树中当前文件
function ideFindRow(rel) {
  return Array.from($$('#ide-tree .ide-row')).find((el) => el.dataset.path === rel) || null;
}
/* 树内联重命名输入框（VS Code 是在树里直接改，不弹 prompt）。
   Enter 提交 / Esc 取消 / 失焦提交；输入法组合期间的 Enter 不算提交。 */
function ideInlineEdit(row, value, onCommit, onCancel) {
  if (!row || row.querySelector('.ide-inline-input')) return;
  const nameEl = row.querySelector('.ide-name');
  if (!nameEl) return;
  const oldText = nameEl.textContent;
  const input = document.createElement('input');
  input.className = 'ide-inline-input';
  input.value = value;
  nameEl.replaceWith(input);
  input.focus();
  const dot = value.lastIndexOf('.');
  try { input.setSelectionRange(0, dot > 0 ? dot : value.length); } catch (e) { /* 忽略 */ }
  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    const v = (input.value || '').trim();
    const span = document.createElement('span');
    span.className = 'ide-name';
    span.textContent = oldText;
    if (input.parentElement) input.replaceWith(span);
    if (commit && v) onCommit(v);
    else if (onCancel) onCancel();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();                 // 别让树的 ↑↓/Enter 抢走
    if (isImeComposing(e)) return;
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}
/* 轻量确认框：复用 IDE 信息浮层（#ide-info）的样式，替掉浏览器原生 confirm()。
   找不到浮层时回退原生 confirm，避免「点了删除没有任何反应」。 */
/* 统一确认框：单选 / 多选都走同一套 #ide-info 浮层；浮层不存在时回退原生 confirm。
   actions = [{ label, cls, run }]，最后一项通常是「取消」（run 为空）。 */
function ideChoose(title, text, actions) {
  const list = (actions || []).filter((a) => a && a.label);
  if (!list.length) return;
  const fire = (a) => {
    if (!a || typeof a.run !== 'function') return;
    const fail = (e) => toast('操作失败：' + (e && e.message ? e.message : e), 'error',
      { action: { label: '重试', run: () => fire(a) } });
    try {
      const p = a.run();
      if (p && typeof p.catch === 'function') p.catch(fail);
    } catch (e) {
      fail(e);
    }
  };
  const box = $('#ide-info');
  const body = $('#ide-info-body');
  if (!box || !body) {
    if (window.confirm(String(title || '确认') + '\n\n' + String(text || ''))) fire(list[0]);
    return;
  }
  const titleEl = $('#ide-info-title');
  if (titleEl) titleEl.textContent = title;
  body.innerHTML = '<p class="ide-confirm-text">' + escapeHtml(text) + '</p>' + '<div class="ide-confirm-actions">' +
    list.map((a, i) => '<button type="button" class="ide-btn' + (a.cls ? ' ' + a.cls : '') + '" data-i="' + i + '">' +
      escapeHtml(a.label) + '</button>').join('') + '</div>';
  box.classList.remove('hidden');
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    box.classList.add('hidden');
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };
  body.querySelectorAll('button[data-i]').forEach((b) => {
    b.onclick = () => {
      const a = list[Number(b.dataset.i)];
      close();
      fire(a);
    };
  });
  document.addEventListener('keydown', onKey, true);
  const first = body.querySelector('button[data-i]');
  if (first) first.focus();
}
function ideConfirm(title, text, okLabel, onOk) {
  ideChoose(title, text, [{ label: okLabel || '确定', cls: 'danger', run: onOk }, { label: '取消' }]);
}
/* PDF 正式 editor item：占用 tab，不写 Monaco model；内容由 Reader 承托。
   阅读器 DOM 仍是单例（按分组实例化留待后续），但 tab / 激活 / 关闭语义与文件一致。 */
async function openPdfItem(rel) {
  const g = ideGroup();
  if (!g) return;
  const prevOpen = g.open;
  if (prevOpen && prevOpen !== rel && g.editor) {
    const pm = g.editor.getModel();
    if (pm && state.ideModels[prevOpen] === pm) {
      try { g.viewStates[prevOpen] = g.editor.saveViewState(); } catch (e) { /* 忽略 */ }
    }
  }
  if (!g.tabs.includes(rel)) g.tabs.push(rel);
  if (g.mdActive) ideMdHideContent(g.id);
  g.open = rel;
  g.activeItem = rel;
  state.ideDir = rel.indexOf('/') >= 0 ? rel.slice(0, rel.lastIndexOf('/')) : '';
  if (g.view && g.view !== 'editor' && g.view !== 'welcome') ideShowView('editor');
  if (g.editor && g.editor.getModel()) { try { g.editor.setModel(null); } catch (e) { /* 忽略 */ } }
  ideOpenFailureHide(g.id);
  if (rel !== prevOpen) ideNavPush(rel);
  if (window.GMIDE && GMIDE.preview && typeof GMIDE.preview.onFileActivated === 'function') {
    try { GMIDE.preview.onFileActivated(rel, prevOpen); } catch (e) { /* 忽略 */ }
  }
  if (typeof ideSyncTabsActive !== 'function' || !ideSyncTabsActive(g)) renderIdeTabs();
  ideUpdateStatus();
  if (typeof ideUpdateActiveButtons === 'function') ideUpdateActiveButtons(rel);
  if (typeof ideRenderCrumbs === 'function') ideRenderCrumbs(rel);
  if (typeof ideSyncTreeActive === 'function') ideSyncTreeActive();
  if (typeof ideRevealInTree === 'function') ideRevealInTree(rel);
  if (typeof ideUpdateDiffBtn === 'function') ideUpdateDiffBtn();
  if (typeof ideWelcomeVisible === 'function') ideWelcomeVisible(false);
  const root = ideRdRootEl(g.id);
  const wrap = ideGroupWrap(g.id);
  const curRel = window.Reader && typeof window.Reader.current === 'function' ? window.Reader.current(g.id) : '';
  if (root && wrap && root.parentElement === wrap && !root.classList.contains('hidden') && curRel === rel) {
    if (typeof ideSyncSurface === 'function') ideSyncSurface();
    return;
  }
  if (!window.Reader || typeof window.Reader.open !== 'function') {
    if (typeof window.gmLoadGroup === 'function') {
      try { await window.gmLoadGroup('reader'); } catch (e) { /* 下面统一提示 */ }
    }
  }
  if (window.Reader && typeof window.Reader.open === 'function') return window.Reader.open(rel, { group: g.id });
  toast('阅读器脚本未加载，请刷新页面', 'error');
}
/* ---------- 打开 / 激活 / 关闭标签 ---------- */
function ideSetRowLoading(rel, on) {
  const row = Array.from($$('#ide-tree .ide-row')).find((el) => el.dataset.path === rel);
  if (row) row.classList.toggle('loading', !!on);
}
async function openIdeFile(rel, opts) {
  if (!rel) return; const wantPreview = !!(opts && opts.preview) && (typeof idePreviewEnabled !== 'function' || idePreviewEnabled());
  const openT0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); window.GMIDE && GMIDE.probe && GMIDE.probe.mark('file.open.start', { rel: rel });
  // 锁定的分组只读展示：新文件落到其它未锁定分组（VS Code Locked Editor Group 语义）
  if (!(opts && opts.group)) {
    const curG = ideGroup();
    const gs = ideGroupsInit();
    if (curG && curG.locked) {
      const alt = Object.keys(gs).find((k) => gs[k] && k !== curG.id && !gs[k].locked);
      if (alt) ideSetActiveGroup(alt);
    }
  }
  if (rel !== state.ideOpen && window.GMIDE && GMIDE.preview && typeof GMIDE.preview.onOpenRequest === 'function') {
    GMIDE.preview.onOpenRequest(rel);
  }
  // 指定分组：需要时先分屏，并把当前分组切过去，后面的 push / activate 都落到这个分组
  if (opts && opts.group) {
    if (!ideGroupsInit()[opts.group]) ideCreateGroupState(opts.group);
    const inTree = (typeof ideLayoutLeafIds === 'function') ? ideLayoutLeafIds() : Object.keys(ideGroupsInit());
    if (!inTree.includes(opts.group)) {
      if (opts.group === 'right') {
        const ng = await ideLayoutSplit(state.ideActiveGroup || 'left', 'right', { force: true });
        if (!ng) return;
      }
    }
    const nowInTree = (typeof ideLayoutLeafIds === 'function') ? ideLayoutLeafIds() : Object.keys(ideGroupsInit());
    if (nowInTree.includes(opts.group) && opts.group !== state.ideActiveGroup) ideSetActiveGroup(opts.group);
  }
  // PDF 不走 Monaco：作为正式 editor tab 打开，内容交给沉浸式阅读器
  if (ideIsPdf(rel)) {
    idePushRecent(rel);
    return openPdfItem(rel);
  }
  // 打开普通代码文件时收起「当前分组」里的阅读器；另一栏的 PDF 不受影响
  if (window.Reader && typeof window.Reader.close === 'function') {
    const gidAct = state.ideActiveGroup;
    const rd = ideRdRootEl(gidAct);
    const rdWrap = rd && rd.closest ? rd.closest('.ide-editor-wrap') : null;
    if (rd && !rd.classList.contains('hidden') && (!rdWrap || rdWrap === ideActiveWrap())) window.Reader.close(gidAct);
  }
  if (state.ideTabList.includes(rel)) {
    ideActivate(rel);
    // 双击 / 明确打开同一个文件 = 把它从预览标签固定下来
    if (opts && opts.pin) idePinTab(rel);
    return;
  }
  // 另一个分组已经打开过 / 模型已存在：直接复用，避免重复读盘把未保存改动冲掉
  if (state.ideCache[rel] || state.ideModels[rel]) {
    ideOpenFailureHide(state.ideActiveGroup);
    state.ideTabList.push(rel);
    ideMarkTabKind(rel, !!(opts && opts.preview));
    ideActivate(rel);
    idePushRecent(rel);
    return;
  }
  /* 请求序号：连续点 A→B 时，若 A 的响应后到，不能让它把已经打开的 B 覆盖掉。
     同时给对应行加 loading，点击后立刻出加载标签 + 骨架（不等磁盘 / 接口）。 */
  const seq = (state.ideOpenReq || 0) + 1;
  state.ideOpenReq = seq;
  const gid = state.ideActiveGroup;
  ideSetRowLoading(rel, true);
  ideLoadingShow(gid, rel);
  state.ideLastOpen = { rel: rel, tabAt: openT0, activeAt: 0, seq: seq };
  let failMsg = '';
  try {
    if (ideIsImage(rel)) {
      // 图片：走 raw 接口取二进制 → Blob URL 预览
      let blob = null;
      try {
        const res = await fetch('/api/sandbox/raw', {
          method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ session_id: state.sessions.current, path: rel }),
        });
        if (!res.ok) {
          let msg = '读取失败';
          try { const j = await res.json(); msg = j.error || msg; } catch (e) { /* 忽略 */ }
          failMsg = msg;
        } else {
          blob = await res.blob();
        }
      } catch (e) { failMsg = String((e && e.message) || e); }
      if (seq !== state.ideOpenReq) return;       // 已有更新的打开请求
      if (!failMsg) {
        state.ideCache[rel] = { image: true, url: URL.createObjectURL(blob), size: blob.size };
        state.ideDirtyMap[rel] = false;
        state.ideTabList.push(rel);
        ideMarkTabKind(rel, wantPreview);
        state.ideChanged.delete(rel);
      }
    } else {
      let r = null;
      try { r = await api('/api/sandbox/file', { session_id: state.sessions.current, path: rel }); }
      catch (e) { failMsg = String((e && e.message) || e); }
      if (seq !== state.ideOpenReq) return;
      if (!failMsg && (!r || !r.ok)) failMsg = (r && r.error) || '读取失败';
      if (!failMsg) {
        state.ideCache[rel] = {
          text: r.text || '', enc: r.encoding || '', mtime: Number(r.mtime) || 0, truncated: !!r.truncated,
        };
        state.ideDirtyMap[rel] = false;
        state.ideTabList.push(rel);
        ideMarkTabKind(rel, wantPreview);
        state.ideChanged.delete(rel);
        if (r.truncated) toast('文件较大，仅载入前 2MB；超过部分不会写回磁盘', 'error');
      }
    }
  } finally {
    ideSetRowLoading(rel, false);
    ideLoadingHide(gid, rel, !failMsg && seq === state.ideOpenReq);
  }
  if (seq !== state.ideOpenReq) return;
  if (failMsg) {
    // 大文件 / 二进制 / 读取失败：在编辑区保留独立占位（重试 / 关闭），不影响其它标签
    window.GMIDE && GMIDE.probe && GMIDE.probe.mark('file.open.error', { rel: rel }); ideOpenFailure(gid, rel, failMsg);
    toast('打开失败：' + failMsg, 'error', {
      action: { label: '重试', run: () => { ideOpenFailureHide(gid); openIdeFile(rel, { pin: true }); } },
    });
    return;
  }
  ideOpenFailureHide(gid);
  ideActivate(rel); idePushRecent(rel); window.GMIDE && GMIDE.probe && GMIDE.probe.mark('file.open.end', { rel: rel, ok: true });
  if (state.ideLastOpen && state.ideLastOpen.seq === seq) {
    state.ideLastOpen.activeAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }
}
/* 面包屑：默认隐藏（顶部 chrome 预算 2 层）；可在命令面板开关，非 file 表面始终不显示。
   点目录段 = 在资源管理器里逐级展开并定位；点文件名 = 定位当前文件。 */
function ideRenderCrumbs(rel, gid) {
  const g = ideGroup(gid);
  const box = $(g.crumbsSel);
  if (!box) return;
  const path = String(rel || '');
  box.innerHTML = '';
  if (!path || !ideCrumbsShown()) { box.classList.add('hidden'); return; }
  const parts = path.split('/').filter(Boolean);
  const file = parts.pop() || path;
  const frag = document.createDocumentFragment();
  let acc = '';
  parts.forEach((seg) => {
    acc = acc ? (acc + '/' + seg) : seg;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ide-crumb';
    b.title = acc;
    const nm = document.createElement('span');
    nm.className = 'ide-crumb-name';
    nm.textContent = seg;
    b.appendChild(nm);
    const dir = acc;
    b.onclick = () => ideRevealInTree(dir);
    frag.appendChild(b);
    const sep = document.createElement('span');
    sep.className = 'ide-crumb-sep';
    sep.textContent = '›';
    frag.appendChild(sep);
  });
  const f = document.createElement('button');
  f.type = 'button';
  f.className = 'ide-crumb file';
  f.title = path;
  const fn = document.createElement('span');
  fn.className = 'ide-crumb-name';
  fn.textContent = file;
  f.appendChild(fn);
  f.onclick = () => ideRevealInTree(path);
  frag.appendChild(f);
  // 符号层：光标所在的最内层 class / function / 标题，点击打开符号快速选择
  const ed = g.editor;
  const pos = ed && typeof ed.getPosition === 'function' ? ed.getPosition() : null;
  if (pos) {
    const syms = ideFileSymbolsNow(path);
    let cur = null;
    for (const s of syms) {
      if (s.line <= pos.lineNumber) cur = s;
    }
    if (cur) {
      const sep = document.createElement('span');
      sep.className = 'ide-crumb-sep';
      sep.textContent = '›';
      frag.appendChild(sep);
      const sb = document.createElement('button');
      sb.type = 'button';
      sb.className = 'ide-crumb symbol';
      sb.title = '跳到符号：' + cur.name + '（L' + cur.line + '）';
      const sn = document.createElement('span');
      sn.className = 'ide-crumb-name';
      sn.textContent = cur.name;
      sb.appendChild(sn);
      sb.onclick = () => { ideSetActiveGroup(g.id); idePaletteOpen('symbol'); };
      frag.appendChild(sb);
    }
  }
  box.appendChild(frag);
  box.classList.remove('hidden');
}
let ideCrumbTimer = 0;
function ideSymbolCrumbSchedule() {
  clearTimeout(ideCrumbTimer);
  ideCrumbTimer = setTimeout(() => {
    if (state.ideOpen) ideRenderCrumbs(state.ideOpen);
  }, 150);
}
function ideActivate(rel) {
  if (!rel) return;
  if (ideIsPdf(rel)) { void openPdfItem(rel); return; }
  const g = ideGroup();
  g.activeItem = rel;
  // 切换文件前保存当前 Monaco 视图状态（光标 / 选区 / 滚动 / 折叠），切回来时恢复
  if (rel !== g.open && state.ideEditor) {
    const prevRel = g.open;
    const prevModel = state.ideEditor.getModel();
    if (prevRel && prevModel && state.ideModels[prevRel] === prevModel) {
      try { g.viewStates[prevRel] = state.ideEditor.saveViewState(); } catch (e) { /* 忽略 */ }
    }
  }
  // 切到普通文件标签：预览标签保留在标签栏，只把预览内容收起
  if (g.mdActive) ideMdHideContent(g.id);
  if (window.GMIDE && GMIDE.preview && typeof GMIDE.preview.onFileActivated === 'function') {
    GMIDE.preview.onFileActivated(rel, state.ideOpen);
  }
  if (rel !== state.ideOpen) ideNavPush(rel);
  // 切回代码标签时收起阅读器：只收起「当前分组」里的阅读器，另一栏的 PDF 不受影响
  if (window.Reader && typeof window.Reader.close === 'function') {
    const rd = ideRdRootEl(g.id);
    const rdWrap = rd && rd.closest ? rd.closest('.ide-editor-wrap') : null;
    if (rd && !rd.classList.contains('hidden') && (!rdWrap || rdWrap === ideGroupWrap(g.id))) window.Reader.close(g.id);
  }
  if (state.ideOpen !== rel) window.GMIDE && GMIDE.probe && GMIDE.probe.mark('tab.switch', { rel: rel, from: state.ideOpen || '' });
  state.ideOpen = rel;
  state.ideDir = rel.indexOf('/') >= 0 ? rel.slice(0, rel.lastIndexOf('/')) : '';
  if (state.ideMonaco && !state.ideEditor) ideEnsureEditor(state.ideMonaco, g.id);
  const c = state.ideCache[rel] || { text: '', enc: '' };
  if (c.image) {
    if (state.ideEditor && state.ideEditor.getModel()) {
      try { state.ideEditor.setModel(null); } catch (e) { /* 忽略 */ }
    }
    const img = $('#ide-image-img');
    if (img) img.src = c.url || '';
    ideShowView('image');
  } else if (state.ideMonaco && state.ideEditor) {
    let model = state.ideModels[rel];
    if (!model) {
      // 给 model 一个 URI，面包屑才有路径可显示（没有 URI 时只显示符号层级）
      const uri = state.ideMonaco.Uri.from({ scheme: 'sandbox', path: '/' + rel });
      model = state.ideMonaco.editor.createModel(c.text, ideLangOf(rel), uri);
      const ts = (state.ideMonacoDefaults || {}).tabSize;
      if (ts) model.updateOptions({ tabSize: ts, insertSpaces: true });
      state.ideModels[rel] = model;
    }
    const prevModel = state.ideEditor.getModel();
    state.ideEditor.setModel(model);
    if (prevModel !== model) {
      const vs = g.viewStates[rel];
      if (vs) { try { state.ideEditor.restoreViewState(vs); } catch (e) { /* 忽略 */ } }
    }
    state.ideEditor.focus();
    ideShowView('editor');
    debugApplyDecorations();
    if (typeof ideAnnoLoad === 'function') ideAnnoLoad(rel);
  } else {
    const t = $('#ide-text');
    if (t) { t.value = c.text; t.disabled = false; }
    ideShowView('fallback');
  }
  if (typeof ideSyncTabsActive !== 'function' || !ideSyncTabsActive(g)) renderIdeTabs();
  ideUpdateStatus();
  ideIntelOnOpen(rel);
  ideUpdateActiveButtons(rel);
  // R：面包屑 / 树同步 / 差异按钮不是首帧必需，放到下一帧，切标签与打开先响应。
  requestAnimationFrame(() => {
    if (state.ideOpen !== rel || ideGroup().id !== g.id) return;
    ideRenderCrumbs(rel);
    ideSyncTreeActive();
    ideRevealInTree(rel);
    ideUpdateDiffBtn();
  });
  if (ideCEligible(rel)) ideCCheck(rel);       // C：打开就做一次语法检查（gcc 很快）
}
function ideCloseTab(rel) {
  if (typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(rel)) {
    if (typeof ideCloseBrowserItem === 'function') ideCloseBrowserItem(rel);
    return;
  }
  if (state.ideDirtyMap[rel]) {
    ideConfirm('未保存的修改', '「' + rel + '」有未保存的修改，仍要关闭吗？', '仍然关闭', () => ideCloseTabForce(rel));
    return;
  }
  ideCloseTabForce(rel);
}
function ideCloseTabForce(rel) {
  const i = (state.ideTabList || []).indexOf(rel);
  if (i < 0) return;
  const g0 = ideGroup();
  const activeId = ideActiveItemId(g0);
  const wasActive = activeId === rel;
  if (g0.md && g0.mdRel === rel) ideMdDiscard(g0.id);
  ideRememberClosed([rel]);
  state.ideTabList.splice(i, 1);
  delete g0.viewStates[rel];
  ideDropTab(rel);
  if (ideIsPdf(rel) && !ideAnyGroupOpen(rel) && window.Reader && typeof window.Reader.current === 'function') {
    ['left', 'right'].forEach((gid) => {
      if (window.Reader.current(gid) === rel) {
        try { window.Reader.close(gid); } catch (e) { /* 忽略 */ }
      }
    });
  }
  if (wasActive) {
    // VS Code：优先激活右侧邻居，没有右侧才回退到左侧
    const next = state.ideTabList[i] || state.ideTabList[i - 1] || '';
    if (next) ideActivateItem(next, g0.id);
    else ideClearEditor();
  } else {
    // 浏览器页签激活时关掉背后的文件页签：只更新 g.open，不抢当前 active item
    if (g0.open === rel) {
      const nextFile = (g0.tabs || []).find((x) => !(typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(x))) || '';
      g0.open = nextFile;
      if (g0.editor && g0.editor.getModel()) { try { g0.editor.setModel(null); } catch (e) { /* 忽略 */ } }
    }
    renderIdeTabs();
  }
}
async function saveIdeFile(opts) {
  return saveIdeFileAt(state.ideOpen, opts);
}
/** 保存指定文件；供当前文件与「保存全部」共用。成功返回 true。 */
async function saveIdeFileAt(relIn, opts) {
  const rel = String(relIn || '');
  if (!rel) return false;
  if (ideIsPdf(rel)) { toast('PDF 文件不支持文本保存', 'error'); return false; }
  const cache = state.ideCache[rel];
  if (cache && cache.image) { toast('图片不支持编辑保存'); return false; }
  // 超过 2MB 的文件只载入了前 2MB；直接保存会把截断内容写回磁盘，必须先拦住
  if (cache && cache.truncated) {
    toast('文件超过 2MB，仅载入了前 2MB，不能直接保存；请用外部编辑器处理', 'error');
    return false;
  }
  const isActive = state.ideOpen === rel;
  const btn = isActive ? $('#ide-save') : null;
  if (btn) btn.classList.add('busy');
  if (window.GMIDE && GMIDE.probe) GMIDE.probe.mark('file.save.start', { rel: rel });
  const content = (state.ideMonaco && state.ideModels[rel])
    ? state.ideModels[rel].getValue()
    : ($('#ide-text') ? $('#ide-text').value : '');
  const payload = { session_id: state.sessions.current, path: rel, content: content };
  // 带上打开时的 mtime：磁盘被别人改过就报冲突，别悄悄覆盖
  const baseMtime = cache ? Number(cache.mtime) : 0;
  if (!(opts && opts.force) && baseMtime > 0) payload.base_mtime = baseMtime;
  try {
    const r = await api('/api/sandbox/save', payload);
    if (r && r.conflict) {
      ideChoose('文件已被外部修改', '「' + rel + '」在你打开后已被修改。\n'
          + '重新载入会丢弃你未保存的编辑；仍然覆盖则以当前编辑器内容为准。', [{ label: '重新载入', run: () => ideReloadFiles([rel], { force: true }) },
          { label: '仍然覆盖', cls: 'danger', run: () => saveIdeFileAt(rel, { force: true }) }, { label: '取消', run: null }, ]);
      return false;
    }
    if (!r || !r.ok) { if (window.GMIDE && GMIDE.probe) GMIDE.probe.mark('file.save.error', { rel: rel }); toast((r && r.error) || '保存失败'); return false; }
    if (window.GMIDE && GMIDE.probe) GMIDE.probe.mark('file.save.end', { rel: rel, ok: true });
    state.ideDirtyMap[rel] = false;
    if (typeof ideDraftClear === 'function') ideDraftClear(rel);
    if (cache) {
      cache.text = content;
      if (r.encoding) cache.enc = r.encoding;
      cache.mtime = Number(r.mtime) || 0;
    }
    renderIdeTabs();
    if (isActive) { ideUpdateStatus(); ideFlashStatus('已保存'); }
    ideRefreshGitMarks();              // 保存后文件名 / 状态字母立刻跟着变
    // 语言服务读的是磁盘上的文件：保存后重跑一次诊断，错误才跟着更新
    if (ideLspEligible(rel)) ideIntelSchedule(rel);
    if (ideMdEligible(rel)) ideMdLintSchedule();
    if (ideCEligible(rel)) ideCCheck(rel);
    return true;
  } catch (e) {
    if (window.GMIDE && GMIDE.probe) GMIDE.probe.mark('file.save.error', { rel: rel });
    toast('保存失败：' + e);
    return false;
  } finally {
    if (btn) btn.classList.remove('busy');
  }
}
/** 保存所有未保存的文件（命令面板「保存全部文件」）。 */
async function ideSaveAll() {
  const groups = ideGroupsInit();
  const targets = [];
  Object.keys(groups).forEach((k) => {
    const g = groups[k];
    (g.tabs || []).forEach((rel) => {
      if (state.ideDirtyMap[rel] && !targets.includes(rel)) targets.push(rel);
    });
    if (g.md && g.mdRel && state.ideDirtyMap[g.mdRel] && !targets.includes(g.mdRel)) {
      targets.push(g.mdRel);       // 源标签已关闭、只留预览标签时也要能保存
    }
  });
  if (!targets.length) { toast('没有未保存的改动'); return; }
  let ok = 0;
  for (const rel of targets) {
    if (await saveIdeFileAt(rel)) ok += 1;
  }
  ideFlashStatus('已保存 ' + ok + '/' + targets.length);
  if (ok < targets.length) toast('部分文件未能保存，请查看提示', 'error');
}
async function ideNew(isDir, baseOverride) {
  const box = $('#ide-tree');
  if (!box) return;
  // 右键菜单指定了目标目录就用它；顶部按钮仍沿用当前选中目录
  const base = baseOverride != null ? String(baseOverride) : (state.ideDir || '');
  // 目标容器：当前选中目录的子级；没有选中目录就放在根
  let host = box;
  if (base) {
    const brow = ideFindRow(base);
    const kids = brow && brow.parentElement
      ? brow.parentElement.querySelector(':scope > .ide-children') : null;
    if (kids) {
      if (kids.classList.contains('hidden')) ideToggleDir(brow, kids);
      host = kids;
    }
  }
  const row = document.createElement('div');
  row.className = 'ide-row';
  row.dataset.dir = isDir ? '1' : '0';
  row.dataset.path = '';
  const care = document.createElement('span');
  care.className = 'ide-caret';
  row.appendChild(care);
  row.appendChild(ideIcoEl(isDir ? 'folder' : 'new.txt', isDir));
  const nm = document.createElement('span');
  nm.className = 'ide-name';
  row.appendChild(nm);
  host.appendChild(row);
  row.scrollIntoView({ block: 'nearest' });
  ideInlineEdit(row, isDir ? '新建文件夹' : '新建文件.txt', async (name) => {
    row.remove();
    const rel = ((base ? base + '/' : '') + name).replace(/^\/+/, '');
    let r;
    try { r = await api('/api/sandbox/new', { session_id: state.sessions.current, path: rel, dir: !!isDir }); }
    catch (e) { return toast('新建失败：' + e); }
    if (!r || !r.ok) { toast((r && r.error) || '新建失败'); return; }
    await loadIdeTree();
    if (!isDir) openIdeFile(rel);
  }, () => { if (row.parentElement) row.remove(); });
}
// 顶部按钮：优先重命名唯一选中项，否则重命名当前打开的文件（保持旧行为）
async function ideRename() {
  const sel = (state.ideSel || []).slice();
  const rel = sel.length === 1 ? sel[0] : (state.ideOpen || sel[0] || '');
  if (rel) ideRenameTarget(rel);
}
/* 重命名任意文件 / 目录（右键菜单与 F2）。目录改名会连所有子路径一起换。 */
async function ideRenameTarget(rel) {
  if (!rel) return;
  // 懒加载：先按需展开到可见位置，否则收起目录里的目标还没有对应行
  await ideRevealInTree(rel);
  const row = ideFindRow(rel);
  if (!row) return;
  const cur = rel.indexOf('/') >= 0 ? rel.slice(rel.lastIndexOf('/') + 1) : rel;
  ideInlineEdit(row, cur, async (name) => {
    if (!name || name === cur) return;
    let r;
    try { r = await api('/api/sandbox/rename', { session_id: state.sessions.current, path: rel, name }); }
    catch (e) { return toast('重命名失败：' + e); }
    if (!r || !r.ok) { toast((r && r.error) || '重命名失败'); return; }
    const dir = rel.indexOf('/') >= 0 ? rel.slice(0, rel.lastIndexOf('/') + 1) : '';
    const neu = dir + name;
    ideRemapPrefix(rel, neu);
    toast('已重命名');
    await loadIdeTree();
    ideSyncSel();
    if (state.ideOpen && state.ideModels[state.ideOpen]) ideActivate(state.ideOpen);
    else renderIdeTabs();
  });
}
async function ideDelete() {
  // 多选时批量删；没有多选就删当前文件（保持原来的单文件行为）
  const sel = (state.ideSel || []).slice();
  const list = sel.length ? sel : (state.ideOpen ? [state.ideOpen] : []);
  ideDeleteTargets(list);
}
/* 删除任意文件 / 目录（右键菜单、Delete 键与顶部按钮共用）。
   目录按 VS Code 的习惯连内容一起删，确认框里会明确列出要删的路径。 */
async function ideDeleteTargets(paths) {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return;
  const title = list.length > 1 ? ('删除 ' + list.length + ' 个项目') : '删除文件';
  const text = list.length > 1
    ? ('确定删除这 ' + list.length + ' 项？此操作不可撤销。\n'
       + list.slice(0, 8).join('\n') + (list.length > 8 ? '\n…' : ''))
    : ('确定删除「' + list[0] + '」？此操作不可撤销。');
  ideConfirm(title, text, '删除', async () => {
    let done = 0;
    const failed = [];
    const groups = ideGroupsInit();
    for (const p of list) {
      const prefix = p + '/';
      try {
        const r = await api('/api/sandbox/delete', {
          session_id: state.sessions.current, path: p, recursive: true,
        });
        if (r && r.ok) done += 1;
        else failed.push((r && r.error) || p);
      } catch (e) { failed.push(String(e)); }
      // 目录删掉后，它下面所有打开的标签 / 缓存也要一起清掉（左右两个分组都处理）
      const match = (t) => t === p || t.indexOf(prefix) === 0;
      Object.keys(groups).forEach((k) => {
        const g = groups[k];
        g.tabs = (g.tabs || []).filter((t) => !match(t));
        if (g.preview && match(g.preview)) g.preview = '';
        if (g.open && match(g.open)) g.open = g.tabs[0] || '';
        if (g.md && match(g.mdRel)) ideMdDiscard(k);
      });
      Object.keys(state.ideModels || {}).forEach((t) => {
        if (!match(t)) return;
        try { state.ideModels[t].dispose(); } catch (e) { /* 忽略 */ }
        delete state.ideModels[t];
      });
      Object.keys(state.ideCache || {}).forEach((t) => {
        if (match(t)) delete state.ideCache[t];
      });
      Object.keys(state.ideDirtyMap || {}).forEach((t) => {
        if (match(t)) delete state.ideDirtyMap[t];
      });
    }
    ideClearSel();
    if (window.GMIDE && GMIDE.preview && typeof GMIDE.preview.onFilesRemoved === 'function') {
      GMIDE.preview.onFilesRemoved(list);
    }
    Object.keys(groups).forEach((k) => {
      const g = groups[k];
      if (g.id === state.ideActiveGroup) {
        if (g.open) ideActivate(g.open);
        else ideClearEditor();
      } else if (g.editor) {
        const model = (g.open && state.ideModels[g.open]) || null;
        try { g.editor.setModel(model); } catch (e) { /* 忽略 */ }
      }
    });
    Object.keys(groups).forEach((gid) => {
      if (gid !== 'left' && !(groups[gid].tabs || []).length && typeof ideLayoutRemoveEmptyGroup === 'function') {
        try { ideLayoutRemoveEmptyGroup(gid); } catch (e) { /* 忽略 */ }
      }
    });
    renderIdeTabs(); ideUpdateStatus();
    await loadIdeTree();
    toast(failed.length
      ? ('已删除 ' + done + ' 项，' + failed.length + ' 项失败')
      : ('已删除 ' + done + ' 项'));
  });
}
/* ---------------- 运行和调试 ---------------- */
function debugRel() { return state.ideOpen || ''; }
function debugApplyDecorations() {
  const M = state.ideMonaco;
  if (!M || !M.Range) return;
  const groups = ideGroupsInit();
  Object.keys(groups).forEach((k) => {
    const g = groups[k];
    const ed = g.editor;
    if (!ed) return;
    const rel = g.open || '';
    const deco = [];
    (state.ideBreakpoints[rel] || []).forEach((line) => {
      deco.push({ range: new M.Range(line, 1, line, 1), options: { glyphMarginClassName: 'ide-bp-glyph' } });
    });
    const ds = state.debugState;
    if (state.debugPaused && ds && (ds.frames || []).length) {
      const top = ds.frames[0];
      if (top && top.path === rel && top.line) {
        deco.push({ range: new M.Range(top.line, 1, top.line, 1),
          options: { isWholeLine: true, className: 'ide-debug-line' } });
      }
    }
    g.debugDecorations = ed.deltaDecorations(g.debugDecorations || [], deco);
  });
}
function debugBindEditor(ed, M, gid) {
  if (!ed || !M || !M.editor) return;
  ed.onMouseDown((e) => {
    const t = e.target && e.target.type;
    if (t !== M.editor.MouseTargetType.GUTTER_GLYPH_MARGIN && t !== M.editor.MouseTargetType.GUTTER_LINE_NUMBERS) return;
    const g = ideGroup(gid);
    const rel = (g && g.open) || debugRel();
    const line = e.target.position && e.target.position.lineNumber;
    if (!rel || !line) return;
    debugToggleBreakpoint(rel, line);
  });
}
function debugToggleBreakpoint(rel, line) {
  const arr = (state.ideBreakpoints[rel] || []).slice();
  const i = arr.indexOf(line);
  if (i >= 0) arr.splice(i, 1); else arr.push(line);
  arr.sort((a, b) => a - b);
  state.ideBreakpoints[rel] = arr;
  debugApplyDecorations();
  debugRenderBreakpoints();
  debugSyncBreakpoints();
}
async function debugSyncBreakpoints() {
  if (!state.debugActive) return;
  const sid = (state.sessions && state.sessions.current) || '';
  if (!sid) return;
  try {
    await api('/api/debug/breakpoints', {
      session_id: sid, breakpoints: state.ideBreakpoints,
    });
  } catch (e) { /* 断点同步失败不打断编辑 */ }
}
function debugRenderBreakpoints() {
  const box = $('#debug-breakpoints');
  if (!box) return;
  const items = [];
  Object.keys(state.ideBreakpoints || {}).forEach((rel) => {
    (state.ideBreakpoints[rel] || []).forEach((line) => items.push({ rel, line }));
  });
  if (!items.length) {
    box.innerHTML = '<div class="ide-empty">在编辑器行号左侧点击添加</div>';
    return;
  }
  box.innerHTML = items.map((it, i) => '<button type="button" class="ide-debug-bp" data-i="' + i + '">'
    + '<span>●</span><span class="df-path">' + escapeHtml(it.rel) + ':' + it.line
    + '</span></button>').join('');
  $$('#debug-breakpoints .ide-debug-bp').forEach((el) => {
    el.onclick = () => {
      const it = items[Number(el.dataset.i)];
      if (it) openIdeFile(it.rel).then(() => ideRevealLine(it.rel, it.line));
    };
  });
}
function ideDebugTaskSync() {
  if (!(window.GMIDE && GMIDE.tasks)) return;
  const T = GMIDE.tasks;
  const cancel = () => { try { debugStop(); } catch (e) { /* 忽略 */ } };
  if (state.debugActive) {
    const detail = state.debugPaused ? '已暂停' : '运行中';
    T.start({
      id: 'debug', kind: 'debug', label: '调试', detail: detail,
      focus: () => ideSwitchSide('debug'), cancel: cancel, retry: () => { try { debugStart(); } catch (e) { /* 忽略 */ } },
    });
    T.update('debug', { detail: detail, cancel: cancel });
  } else if (T.get && T.get('debug') && T.get('debug').state === 'running') {
    T.finish('debug', { state: 'ok', detail: '已结束', ttl: 2000 });
  }
}
function debugRenderState(ds) {
  state.debugState = ds || null;
  state.debugPaused = !!(ds && ds.paused);
  ideDebugTaskSync();
  const stack = $('#debug-stack');
  const vars = $('#debug-vars');
  const out = $('#debug-output');
  if (stack) {
    const frames = (ds && ds.frames) || [];
    const key = JSON.stringify(frames);
    if (stack._gmKey !== key) {
      stack._gmKey = key;
      stack.innerHTML = frames.length ? frames.map((f, i) =>
        '<button type="button" class="ide-debug-frame' + (i === 0 ? ' on' : '')
        + '" data-i="' + i + '"><span>' + escapeHtml(f.name || '(anonymous)')
        + '</span><span class="df-path">' + escapeHtml((f.path || '') + ':' + (f.line || ''))
        + '</span></button>').join('')
        : '<div class="ide-empty">' + (state.debugActive ? '运行中…' : '未启动') + '</div>';
      $$('#debug-stack .ide-debug-frame').forEach((el) => {
        el.onclick = () => {
          const f = frames[Number(el.dataset.i)];
          if (f && f.path) openIdeFile(f.path).then(() => ideRevealLine(f.path, f.line));
        };
      });
    }
  }
  if (vars) {
    const scopes = (ds && ds.scopes) || [];
    const key = JSON.stringify(scopes);
    if (vars._gmKey !== key) {
      vars._gmKey = key;
      vars.innerHTML = scopes.length ? scopes.map((sc) =>
        '<div class="ide-debug-scope"><b>' + escapeHtml(sc.name || 'scope') + '</b>'
        + (sc.variables || []).map((v) => '<div class="ide-debug-var"><i>' + escapeHtml(v.name) + '</i><span>'
          + escapeHtml(v.value) + '</span></div>').join('') + '</div>').join('')
        : '<div class="ide-empty">—</div>';
    }
  }
  if (out) {
    const text = ((ds && ds.output) || []).join('\n');
    if (out._gmKey !== text) { out._gmKey = text; out.textContent = text; }
  }
  debugApplyDecorations();
  // 停在某个文件时自动跳过去（只在最上方栈帧变化时跳，避免每 600ms 抢焦点）
  if (state.debugPaused && ds && (ds.frames || []).length) {
    const top = ds.frames[0];
    const key = top.path + ':' + top.line;
    if (top.path && key !== state.debugLastFrame) {
      state.debugLastFrame = key;
      openIdeFile(top.path).then(() => ideRevealLine(top.path, top.line));
    }
  }
}
async function debugPoll(force) {
  if (!force && !state.debugActive) return;
  clearTimeout(state.debugTimer);
  const sid = (state.sessions && state.sessions.current) || '';
  if (!sid) return;
  try {
    const r = await api('/api/debug/state', { session_id: sid });
    if (r && r.ok) {
      state.debugActive = !!r.running;
      debugRenderState(r);
    }
  } catch (e) { /* 调试进程退出时接口可能先失败 */ }
  if (state.debugActive) state.debugTimer = setTimeout(() => debugPoll(false), 600);
}
function debugParseArgs(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] != null ? m[1] : (m[2] != null ? m[2] : m[3]));
  return out;
}
async function debugStart() {
  const sid = (state.sessions && state.sessions.current) || '';
  if (!sid) return toast('先打开一个会话');
  const prog = ($('#debug-program') && $('#debug-program').value.trim()) || state.ideOpen;
  if (!prog) return toast('先打开一个文件，或填写脚本路径');
  const btn = $('#debug-start');
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/debug/start', {
      session_id: sid, program: prog, args: debugParseArgs($('#debug-args') && $('#debug-args').value),
      breakpoints: state.ideBreakpoints, stop_on_entry: !!($('#debug-stop-entry') && $('#debug-stop-entry').checked),
    });
    if (!r || !r.ok) throw new Error((r && r.error) || '启动失败');
    state.debugActive = true;
    state.debugLastFrame = '';
    ideDebugTaskSync();
    debugPoll(true);
    toast('调试已启动：' + (r.program || prog));
  } catch (e) {
    if (window.GMIDE && GMIDE.tasks) {
      const T = GMIDE.tasks;
      T.start({ id: 'debug', kind: 'debug', label: '调试', detail: '启动失败', focus: () => ideSwitchSide('debug') });
      T.finish('debug', { state: 'error', error: String((e && e.message) || e), detail: '启动失败', retry: () => { debugStart(); } });
    }
    toastErr('启动调试', e);
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function debugStop() {
  const sid = (state.sessions && state.sessions.current) || '';
  if (!sid) return;
  try { await api('/api/debug/stop', { session_id: sid }); } catch (e) { /* 忽略 */ }
  state.debugActive = false;
  state.debugPaused = false;
  clearTimeout(state.debugTimer);
  debugRenderState(null);
  ideDebugTaskSync();
}
async function debugAction(act) {
  const sid = (state.sessions && state.sessions.current) || '';
  if (!sid) return toast('先打开一个会话');
  try {
    const r = await api('/api/debug/action', { session_id: sid, action: act });
    if (!r || !r.ok) throw new Error((r && r.error) || '操作失败');
    debugPoll(true);
  } catch (e) {
    toastErr('调试操作', e);
  }
}
async function debugEvaluate() {
  const sid = (state.sessions && state.sessions.current) || '';
  const inp = $('#debug-eval-input');
  const box = $('#debug-eval-result');
  const expr = inp ? inp.value.trim() : '';
  if (!sid || !expr) return;
  try {
    const r = await api('/api/debug/evaluate', { session_id: sid, expression: expr });
    if (box) box.textContent = (r && r.ok) ? String(r.value) : ((r && r.error) || '求值失败');
  } catch (e) {
    if (box) box.textContent = '求值失败：' + e;
  }
}
function debugBindControls() {
  const start = $('#debug-start');
  if (!start || start.dataset.bound === '1') return;   // 面板未挂载 / 已绑定
  start.dataset.bound = '1';
  start.onclick = debugStart;
  const stop = $('#debug-stop');
  if (stop) stop.onclick = debugStop;
  const refresh = $('#debug-refresh');
  if (refresh) refresh.onclick = () => debugPoll(true);
  $$('#ide-side-debug .ide-debug-toolbar [data-dact]').forEach((b) => {
    b.onclick = () => debugAction(b.dataset.dact);
  });
  const prog = $('#debug-program');
  if (prog) {
    prog.addEventListener('focus', () => {
      if (!prog.value && state.ideOpen) prog.value = state.ideOpen;
    });
  }
  const ev = $('#debug-eval-input');
  if (ev) {
    ev.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter') { e.preventDefault(); debugEvaluate(); }
    });
  }
  // 调试快捷键由 init.js 的统一 ide 作用域分发调用（键位可在「?」清单里改）
  debugRenderBreakpoints();
}
/* 调试快捷键的具体动作。键位判定 / 焦点保护都在 init.js 的 ide 分发里，
   这里只做「这个 id 对应干什么」——避免两处各写一份 F5/F10/F11。 */
function ideDebugShortcut(id) {
  if (id === 'ide.debugStart') {
    if (state.debugPaused) debugAction('continue'); else debugStart();
  } else if (id === 'ide.debugNext') {
    debugAction('next');
  } else if (id === 'ide.debugIn') {
    debugAction('step_in');
  } else if (id === 'ide.debugOut') {
    debugAction('step_out');
  } else if (id === 'ide.debugStop') {
    debugStop();
  }
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', debugBindControls);
} else {
  debugBindControls();
}
// IDE 面板惰性挂载：挂载完成后再绑一次调试控件（未挂载时上面那次是空操作）
document.addEventListener('gm:panel-mounted', (e) => {
  if (e.detail && e.detail.id === 'ide-panel') debugBindControls();
});
/* ---------- 开发工具状态（扩展管理的最小可用形态） ----------
   不安装任何东西，只调用后端已有的 /api/ide/tools/status 展示本机工具可用性。
   第三方扩展宿主暂不提供；VS Code 打开 / 导入入口保持不变。 */
const IDE_TOOL_ROWS = [['python', 'Python 运行时', ''], ['ruff', 'ruff', 'Python 检查与格式化'],
  ['gcc', 'gcc / clang', 'C/C++ 语法检查与构建'], ['cxx', 'g++ / clang++', 'C++ 编译'], ['gdb', 'gdb / lldb', '调试器'],
  ['clangd', 'clangd', 'C/C++ 语言服务'], ['clang_format', 'clang-format', 'C/C++ 格式化'], ];
let ideToolsData = null;
let ideToolsAt = 0;
let ideToolsBusy = false;
async function ideToolsRefresh(force) {
  const list = $('#ide-tools-list');
  if (!force && ideToolsData && Date.now() - ideToolsAt < 30000) { ideToolsRender(); return; }
  if (ideToolsBusy) return;
  ideToolsBusy = true;
  if (list) list.innerHTML = '<div class="ide-empty">正在检查本机工具…</div>';
  try {
    const r = await api('/api/ide/tools/status', {
      session_id: state.sessions.current, force: !!force,
    });
    if (r && r.ok) {
      ideToolsData = r.tools || {};
      ideToolsAt = Date.now();
    } else if (list) {
      list.innerHTML = '<div class="ide-empty">检查失败：' + escapeHtml((r && r.error) || '未知错误') + '</div>';
    }
  } catch (e) {
    if (list) list.innerHTML = '<div class="ide-empty">检查失败：' + escapeHtml(String(e)) + '</div>';
  } finally {
    ideToolsBusy = false;
  }
  ideToolsRender();
}
function ideToolsRender() {
  const list = $('#ide-tools-list');
  if (!list || !ideToolsData) return;
  list.innerHTML = '';
  IDE_TOOL_ROWS.forEach(([key, name, note]) => {
    const path = String(ideToolsData[key] || '');
    const row = document.createElement('div');
    row.className = 'ide-tool-row' + (path ? ' ok' : '');
    const dot = document.createElement('span');
    dot.className = 'ide-tool-dot' + (path ? ' ok' : '');
    const main = document.createElement('span');
    main.className = 'ide-tool-main';
    const nm = document.createElement('span');
    nm.className = 'ide-tool-name';
    nm.textContent = name;
    const sub = document.createElement('span');
    sub.className = 'ide-tool-sub';
    sub.textContent = path ? ((note ? note + ' · ' : '') + path) : ((note ? note + ' · ' : '') + '未检测到');
    main.appendChild(nm);
    main.appendChild(sub);
    row.appendChild(dot);
    row.appendChild(main);
    list.appendChild(row);
  });
}
/* 轻量符号提取：给快速打开的 @、面包屑和 Ctrl+Shift+O 用，不依赖语言服务。
   Python / JS / TS / Go / Rust / C 系按常见声明正则；Markdown 取标题。 */
function ideFileSymbolsNow(relIn) {
  const rel = relIn || state.ideOpen;
  const model = rel && state.ideModels[rel];
  if (!model) return [];
  const cache = state.ideSymbolCache;
  const version = model.getVersionId ? model.getVersionId() : 0;
  if (cache && cache.rel === rel && cache.version === version) return cache.items;
  const text = model.getValue();
  const isMd = /\.(md|markdown)$/i.test(rel);
  const out = [];
  text.split('\n').forEach((line, i) => {
    if (isMd) {
      const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (m && m[2]) out.push({ name: m[2], line: i + 1, depth: m[1].length - 1 });
      return;
    }
    let m = /^\s*(?:export\s+)?(?:async\s+)?(class|def|function|func|fn|interface|struct|enum|type|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (m) { out.push({ name: m[2], line: i + 1, depth: 0 }); return; }
    m = /^\s*(?:public|private|protected)?\s*(?:static\s+)?[A-Za-z_$][\w$<>\[\]., ]*\s+([A-Za-z_$][\w$]*)\s*\([^;]*$/.exec(line);
    if (m && !['if', 'for', 'while', 'switch', 'catch'].includes(m[1])) {
      out.push({ name: m[1], line: i + 1, depth: 0 });
    }
  });
  const items = out.slice(0, 400);
  state.ideSymbolCache = { rel: rel, version: version, items: items };
  return items;
}
/* ---------- 阶段 3：VS Code 联动 ---------- */
async function ideOpenInVsCode() {
  try {
    const r = await api('/api/sandbox/open_vscode', { session_id: state.sessions.current, path: state.ideOpen || '' });
    if (!r || !r.ok) { toast((r && r.error) || '打开失败'); return; }
    toast('已在 VS Code 中打开');
  } catch (e) { toast('打开失败：' + e); }
}
function ideInfoShow(title, rows) {
  const box = $('#ide-info');
  if (!box) return;
  $('#ide-info-title').textContent = title;
  $('#ide-info-body').innerHTML = rows;
  box.classList.remove('hidden');
}
async function ideImportVsCode() {
  let r;
  try { r = await api('/api/vscode/import', {}); }
  catch (e) { return toast('读取 VS Code 配置失败：' + e); }
  if (!r || !r.ok) { toast((r && r.error) || '读取 VS Code 配置失败'); return; }
  const st = r.settings || {};
  state.ideMonacoDefaults = st;
  const LABELS = {
    fontSize: '字号 (editor.fontSize)', tabSize: '缩进 (editor.tabSize)', fontFamily: '字体 (editor.fontFamily)',
    wordWrap: '自动换行 (editor.wordWrap)', mouseWheelZoom: 'Ctrl+滚轮缩放 (editor.mouseWheelZoom)',
  };
  const applied = Object.keys(LABELS).filter((k) => st[k] !== undefined && st[k] !== '');
  if (state.ideEditor) {
    const opt = {};
    if (st.fontSize) opt.fontSize = st.fontSize;
    if (st.tabSize) opt.tabSize = st.tabSize;
    if (st.fontFamily) opt.fontFamily = st.fontFamily;
    if (st.wordWrap) opt.wordWrap = st.wordWrap;
    if (typeof st.mouseWheelZoom === 'boolean') opt.mouseWheelZoom = st.mouseWheelZoom;
    if (Object.keys(opt).length) {
      const gs = ideGroupsInit();
      Object.keys(gs).forEach((k) => {
        const ed = gs[k].editor;
        if (ed) { try { ed.updateOptions(opt); } catch (e) { /* 忽略 */ } }
      });
    }
  }
  if (st.tabSize) {
    Object.keys(state.ideModels || {}).forEach((k) => {
      try { state.ideModels[k].updateOptions({ tabSize: st.tabSize, insertSpaces: true }); } catch (e) { /* 忽略 */ }
    });
  }
  const exts = r.extensions || [];
  const paths = r.paths || {};
  let html = '<p class="hint">只读同步：设置已应用到编辑器；扩展仅列出，<b>不会安装</b>（要真正使用插件请用「在 VS Code 中打开」）。</p>';
  html += '<h4>已应用设置（共读取 ' + escapeHtml(String(st._count || 0)) + ' 项）</h4>';
  html += applied.length
    ? '<ul>' + applied.map((k) => '<li>' + escapeHtml(LABELS[k]) + '：' + escapeHtml(String(st[k])) + '</li>').join('') + '</ul>'
    : '<p class="hint">你的 VS Code 没有设置这几项（字号 / 缩进 / 字体 / 换行 / 滚轮缩放）。</p>';
  // 「空白字符」不跟着导入值走：它由「设置 → 外观与对话」统一管，避免两个来源互相打架
  html += '<p class="hint">空白字符显示（editor.renderWhitespace）不受此处影响，请到「设置 → 外观与对话 → 空白字符」调整'
        + (st.renderWhitespace ? '（你的 VS Code 当前是 ' + escapeHtml(String(st.renderWhitespace)) + '）。' : '。') + '</p>';
  html += '<h4>检测到的扩展（' + exts.length + '）</h4>';
  html += exts.length
    ? '<ul>' + exts.slice(0, 200).map((e) => '<li>' + escapeHtml(e) + '</li>').join('') + '</ul>'
    : '<p class="hint">未检测到扩展目录。</p>';
  html += '<h4>配置来源</h4><ul>' + '<li>设置：' + escapeHtml(paths.settings || '未找到') + '</li>' +
    '<li>快捷键：' + escapeHtml(paths.keybindings || '未找到') + '</li>' +
    '<li>扩展目录：' + escapeHtml(paths.extensions || '未找到') + '</li></ul>';
  ideInfoShow('从 VS Code 导入', html);
}
// AI 改文件后：高亮 + 刷新；若改的正是当前打开的文件且未编辑，则自动重载
let ideReloadTimer = null;
function ideOnToolDone(obj, row, sid) {
  if (!obj || !obj.write) return;
  const a = obj.args || {};
  const paths = [a.path, a.from, a.to].filter((p) => !!p)
    .map((p) => String(p).replace(/\\/g, '/'));
  paths.forEach((p) => { state.ideChanged.add(p); });
  // 记下这次写操作：同一轮同一文件合并成一条审阅记录
  if (obj.undo && /^(write_file|edit_file|multi_edit|apply_patch|apply_worktree|delete_file|move_file|copy_file|make_dir|notebook_edit|recover_file|download_file|doc_create)$/.test(obj.name)) {
    const p = String(a.path || a.to || a.from || '').replace(/\\/g, '/');
    if (p) ideReviewAdd(p, obj.undo, obj.name, a, row, sid);
  }
  ideUpdateDiffBtn();
  if (state.uiMode !== 'ide') return;
  clearTimeout(ideReloadTimer);
  ideReloadTimer = setTimeout(async () => {
    const open = state.ideOpen;
    await loadIdeTree();
    const openIsImage = !!(open && state.ideCache[open] && state.ideCache[open].image);
    if (open && state.ideChanged.has(open) && !state.ideDirtyMap[open] && !openIsImage) {
      try {
        const r = await api('/api/sandbox/file', { session_id: state.sessions.current, path: open });
        if (r && r.ok && state.ideOpen === open) {
          state.ideCache[open] = { text: r.text || '', enc: r.encoding || '', mtime: Number(r.mtime) || 0 };
          if (state.ideModels[open]) state.ideModels[open].setValue(r.text || '');
          else { const t = $('#ide-text'); if (t) t.value = r.text || ''; }
          ideSetDirty(open, false);
          state.ideChanged.delete(open);
          await loadIdeTree();
          toast('AI 修改了当前文件，已刷新');
        }
      } catch (e) { /* 忽略 */ }
    }
  }, 250);
}
/* ---------------- 文件批注（统一 annotations 表） ----------------
   行区间锚定 + quote 兜底；左侧活动栏「批注」面板列出当前文件的批注。
   与 PDF 阅读器、笔记库共用 /api/anno/*，后续换存储不影响这里。 */
state.ideAnnos = [];
state.ideAnnoDecos = [];
function ideAnnoLines(a) {
  const s = Math.max(1, Number(a.line_start || 1));
  const e = Math.max(s, Number(a.line_end || s));
  return [s, e];
}
async function ideAnnoLoad(rel) {
  const key = rel || state.ideOpen || '';
  state.ideAnnoFile = key;
  const fileEl = $('#ide-anno-file');
  if (fileEl) fileEl.textContent = key || '（未打开文件）';
  if (!key) { state.ideAnnos = []; ideAnnoRender(); ideAnnoDecorate(); return; }
  try {
    const r = await AnnoKit.list('doc', { session_id: state.sessions.current, path: key });
    if (state.ideAnnoFile !== key) return;      // 期间切了文件，丢弃旧结果
    state.ideAnnos = (r && r.ok && r.items) || [];
  } catch (e) { state.ideAnnos = []; }
  ideAnnoRender();
  ideAnnoDecorate();
}
function ideAnnoRender() {
  const box = $('#ide-anno-list');
  const badge = $('#ide-anno-badge');
  const list = state.ideAnnos || [];
  if (badge) {
    badge.textContent = list.length ? String(list.length) : '';
    badge.classList.toggle('hidden', !list.length);
  }
  if (!box) return;
  if (!list.length) {
    box.innerHTML = '<div class="ide-empty">还没有批注。选中行后按 Ctrl+Alt+M 添加。</div>';
    return;
  }
  box.innerHTML = list.map((a) => {
    const [s, e] = ideAnnoLines(a);
    const head = s === e ? ('第 ' + s + ' 行') : ('第 ' + s + '–' + e + ' 行');
    const body = a.comment ? escapeHtml(a.comment)
      : (a.quote ? escapeHtml(a.quote.slice(0, 120)) : '高亮');
    return '<div class="ide-anno-item" data-id="' + escapeHtml(a.id) + '" data-line="' + s + '">'
      + '<div class="ide-anno-head"><span>' + head + '</span><button data-del title="删除">✕</button></div>'
      + '<div class="ide-anno-body">' + body + '</div>'
      + (a.quote && a.comment
        ? '<div class="ide-anno-quote">' + escapeHtml(a.quote.slice(0, 120)) + '</div>' : '')
      + '</div>';
  }).join('');
  $$('#ide-anno-list .ide-anno-item').forEach((row) => {
    row.onclick = (ev) => {
      if (ev.target.closest('[data-del]')) return;
      ideAnnoJump(Number(row.dataset.line));
    };
    const del = row.querySelector('[data-del]');
    if (del) del.onclick = async (ev) => {
      ev.stopPropagation();
      if (!(await AnnoKit.confirmDelete())) return;
      await AnnoKit.remove('doc', {
        session_id: state.sessions.current, id: row.dataset.id, path: state.ideAnnoFile,
      });
      ideAnnoLoad(state.ideAnnoFile);
    };
  });
}
function ideAnnoDecorate() {
  const ed = state.ideEditor;
  const M = state.ideMonaco;
  if (!ed || !M || !M.Range) return;
  const deco = [];
  (state.ideAnnos || []).forEach((a) => {
    const [s, e] = ideAnnoLines(a);
    deco.push({
      range: new M.Range(s, 1, e, 1), options: {
        isWholeLine: true, className: 'ide-anno-line', hoverMessage: { value: a.comment || a.quote || '批注' },
      },
    });
  });
  state.ideAnnoDecos = ed.deltaDecorations(state.ideAnnoDecos || [], deco);
}
function ideAnnoJump(line) {
  const ed = state.ideEditor;
  if (!ed || !line) return;
  ed.revealLineInCenter(line);
  ed.setPosition({ lineNumber: line, column: 1 });
  ed.focus();
}
async function ideAnnoAdd() {
  const ed = state.ideEditor;
  const rel = state.ideOpen;
  if (!ed || !rel) return toast('先打开一个文件');
  const sel = ed.getSelection();
  const model = ed.getModel();
  if (!sel || !model) return;
  const s = sel.startLineNumber;
  const e = sel.endLineNumber;
  const quote = String(model.getValueInRange(sel) || '').trim().slice(0, 400);
  // Electron 不支持 window.prompt：统一走应用内输入框
  const comment = (typeof appPrompt === 'function')
    ? await appPrompt('批注内容（留空 = 只做行高亮）', '')
    : (() => { try { return window.prompt('批注内容（留空 = 只做行高亮）：', ''); } catch (e) { return null; } })();
  if (comment === null) return;
  const txt = String(comment || '').trim();
  if (!txt && !quote) return toast('没有可批注的内容');
  const r = await AnnoKit.save('doc', {
    session_id: state.sessions.current, path: rel, kind: txt ? 'note' : 'highlight', quote: quote, comment: txt,
    anchor: { line_start: s, line_end: e },
  });
  if (!r || !r.ok) return toast('保存失败：' + ((r && r.error) || ''));
  ideSwitchSide('annos');
  ideAnnoLoad(rel);
  toast('已添加批注');
}
