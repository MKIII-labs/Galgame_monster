'use strict';
/* ============================================================
   IDE 命令面板 / 快速打开（Ctrl+Shift+P / Ctrl+P / F1）
   ------------------------------------------------------------
   M1：从 ide-core.js 迁出，复用 GMIDE 内核的命令注册表 / store / dom / storage / api。
   UX-A：同一张命令注册表补齐「最近使用 / 分组 / 快捷键同源 / 不可用原因 / 键盘可达」，
   快捷键展示直接读 HK_DEFS（改键后自动更新），不再在面板里写死第二份键位。
   对外仍保留 idePaletteOpen / idePaletteClose / idePaletteRender / idePaletteMove / idePaletteRun。
   ============================================================ */
(function () {
  const K = window.GMIDE;
  if (!K) return;
  const store = K.createStore({ open: false, mode: 'file', sel: 0, items: [] });
  const el = K.dom.el;
  const clear = K.dom.clear;

  /* 可用性判断：命令面板里给出「为什么不能执行」，而不是静默无响应。 */
  function ideHasFile() {
    return typeof state !== 'undefined' && !!state && !!state.ideOpen;
  }
  function ideHasTabs() {
    return typeof state !== 'undefined' && !!state && Array.isArray(state.ideTabList) && state.ideTabList.length > 0;
  }
  function ideFileEnds(re) {
    return ideHasFile() && re.test(String(state.ideOpen || ''));
  }
  function ideDebugging() {
    return typeof state !== 'undefined' && !!state && !!state.debugActive;
  }
  function ideSplitOn() {
    return typeof state !== 'undefined' && !!state && !!state.ideSplit;
  }
  const needFile = () => (ideHasFile() ? true : '先打开一个文件');
  const needTabish = () => (ideHasTabs() ? true : '没有打开的标签');
  const needSelection = () => {
    if (!ideHasFile()) return '先打开一个文件';
    const ed = state.ideEditor;
    const sel = ed && typeof ed.getSelection === 'function' ? ed.getSelection() : null;
    if (!sel || (typeof sel.isEmpty === 'function' && sel.isEmpty())) return '先在编辑器里选中要改的代码';
    return true;
  };
  const canRunFile = () => {
    if (!ideHasFile()) return '先打开一个文件';
    const rel = String(state.ideOpen || '');
    if (/\.tex$/i.test(rel) || /\.py$/i.test(rel) || /\.(c|cc|cpp|cxx)$/i.test(rel)) return true;
    return '当前文件类型不支持运行（支持 .tex / .py / .c / .cpp）';
  };
  const needTerm = () => (typeof ideTermState !== 'undefined' && ideTermState ? true : '没有打开的终端');
  const needTermAlive = () => {
    if (!(typeof ideTermState !== 'undefined' && ideTermState)) return '没有打开的终端';
    return ideTermState.alive ? true : '终端未运行，可按回车重启';
  };
  const reviewOpen = () => (typeof ideReviewIsOpen === 'function' && ideReviewIsOpen() ? true : '当前没有打开的审阅');
  const reviewCanAi = () => {
    if (!(typeof ideReviewIsOpen === 'function' && ideReviewIsOpen())) return '当前没有打开的审阅';
    if (typeof ideReviewCanAct === 'function' && ideReviewCanAct()) return true;
    return (typeof ideReviewMode === 'function' && ideReviewMode() === 'ai') ? '审阅正忙，请稍候' : '当前为只读 / 摘要视图，不能审阅改动';
  };
  const needMd = () => (ideFileEnds(/\.(md|markdown)$/i) ? true : '先打开 Markdown 文件');
  const needTex = () => (ideFileEnds(/\.tex$/i) ? true : '先打开 LaTeX 文件');
  const needPy = () => (ideFileEnds(/\.py$/i) ? true : '先打开 Python 文件');
  const needC = () => (ideFileEnds(/\.(c|h)$/i) ? true : '先打开 C 文件');
  const needDebug = () => (ideDebugging() ? true : '先启动调试');

  /* 命令目录：id 省略时用 title 作稳定标识；MRU 仍按 title 存旧键 gm.ide.cmdMru，保证升级后不丢历史。
     hk 指向 web/hotkeys.js 的 HK_DEFS id：面板显示的快捷键与用户改键同源；when 返回原因即禁用。 */
  const CMD_GROUP_RULES = [
    ['打开与导航', /快速打开|后退（|前进（|重新打开|在侧边打开|打开 \/ 关闭底部面板|打开当前 LaTeX/],
    ['搜索与替换', /搜索|替换|问题面板|文件大纲|转到定义|查找引用|重命名符号|上一个问题|下一个问题/],
    ['审阅与 AI', /审阅|AI |改动|时间线|批注|轻量模型/],
    ['终端与运行', /终端|运行|调试|编译|构建|Python：|C：|LaTeX|格式化/],
    ['预览与导出', /预览|导出/],
    ['文件与保存', /保存|新建|重命名当前|删除当前|固定当前|关闭|刷新目录树/],
    ['视图与面板', /显示|收起|最大化|拆分|Zen|折叠|开发工具|Solo/],
  ];
  function cmdGroupOf(title) {
    const t = String(title || '');
    for (const [name, re] of CMD_GROUP_RULES) if (re.test(t)) return name;
    return '其他';
  }
  function cmdGroupIndex(title) {
    const g = cmdGroupOf(title);
    const i = CMD_GROUP_RULES.findIndex((x) => x[0] === g);
    return i < 0 ? CMD_GROUP_RULES.length : i;
  }
  function contextCommandTitles() {
    const out = [];
    if (typeof ideFileEnds === 'function') {
      if (ideFileEnds(/\.(md|markdown)$/i)) out.push('Markdown 预览', 'Markdown 预览到侧边', '预览并导出 Markdown 为 HTML');
      if (ideFileEnds(/\.py$/i)) out.push('问题面板', '转到定义', 'Python：ruff 检查');
    }
    out.push('保存当前文件', '快速打开文件', '在沙箱内搜索');
    if (typeof ideReviewIsOpen === 'function' && ideReviewIsOpen()) out.push('审阅：下一处（hunk）', '审阅：接受当前改动', '审阅：拒绝当前改动');
    if (typeof ideTermState !== 'undefined' && ideTermState) out.push('终端：中断当前命令', '终端：重启当前终端', '终端：切换到下一个终端');
    if (typeof idePreviewAnyOpen === 'function' && idePreviewAnyOpen()) out.push('重新加载当前预览');
    return out;
  }
  const PALETTE_COMMANDS = [
    { title: '保存当前文件', key: 'Ctrl+S', hk: 'ide.save', when: needFile, run: () => saveIdeFile() },
    { title: '保存全部文件', when: () => (ideHasTabs() ? true : '没有打开的文件'), run: () => ideSaveAll() },
    { title: '命令面板', key: 'Ctrl+Shift+P', hk: 'ide.palette', run: () => idePaletteOpen('cmd') },
    { title: '快速打开文件', key: 'Ctrl+P', hk: 'ide.open', run: () => idePaletteOpen('file') },
    { title: '快捷键 HUD', hk: 'global.help', run: () => ideHudToggle() },
    { title: '首次使用引导', run: () => ideGuideShow(true) },
    { title: '新建文件', run: () => ideNew(false) },
    { title: '新建文件夹', run: () => ideNew(true) },
    { title: '重命名当前文件', key: 'F2', when: needFile, run: () => ideRename() },
    { title: '删除当前文件', when: needFile, run: () => ideDelete() },
    { title: '刷新目录树', run: () => loadIdeTree() },
    { title: '在沙箱内搜索', run: () => ideSwitchSide('search') },
    { title: '在当前文件中搜索', when: needFile, run: () => {
      const r = document.querySelector('#ide-search-scope-file'); if (r) r.checked = true;
      ideSwitchSide('search');
      const i = document.querySelector('#ide-search-input'); if (i) i.focus();
    } },
    { title: '撤销上次替换', when: () => (state.ideLastReplace && state.ideLastReplace.token ? true : '没有可撤销的替换'), run: () => ideUndoLastReplace() },
    { title: '关闭当前标签', key: 'Ctrl+W', when: needFile, run: () => {
      const g = ideGroup();
      if (g && g.md && g.mdActive) ideMdCloseTab(g.id); else ideCloseTab(state.ideOpen);
    } },
    { title: '关闭其他标签', when: () => (ideHasTabs() && state.ideTabList.length > 1 ? true : '没有其他标签'), run: () => ideCloseTabs((p) => p !== state.ideOpen, '关闭其他') },
    { title: '关闭右侧标签', when: () => (ideHasTabs() && state.ideTabList.indexOf(state.ideOpen) < state.ideTabList.length - 1 ? true : '右侧没有标签'), run: () => {
      const i = state.ideTabList.indexOf(state.ideOpen);
      ideCloseTabs((p) => state.ideTabList.indexOf(p) > i, '关闭右侧');
    } },
    { title: '关闭已保存标签', when: () => {
      const g = (typeof ideGroup === 'function') ? ideGroup() : null;
      const saved = g ? (g.tabs || []).filter((p) => !ideIsBrowserItem(p) && !state.ideDirtyMap[p]) : [];
      return saved.length ? true : '当前分组没有已保存的标签';
    }, run: () => { if (typeof ideCloseSavedTabs === 'function') ideCloseSavedTabs(); } },
    { title: '关闭全部标签', when: needTabish, run: () => ideCloseTabs(() => true, '全部关闭') },
    { title: '保持打开（取消预览状态）', when: () => (state.idePreviewTab && state.idePreviewTab === state.ideOpen ? true : '当前标签不是预览标签'), run: () => idePinTab(state.ideOpen) },
    { title: '固定当前标签', when: () => {
      const g = (typeof ideGroup === 'function') ? ideGroup() : null;
      const rel = g && g.open;
      if (!rel || ideIsBrowserItem(rel) || !(g.tabs || []).includes(rel)) return '当前没有可固定的文件标签';
      return ideIsTabPinned(g.id, rel) ? '当前标签已固定' : true;
    }, run: () => { const g = ideGroup(); if (g && g.open) ideTabSetPinned(g.open, g.id, true); } },
    { title: '取消固定当前标签', when: () => {
      const g = (typeof ideGroup === 'function') ? ideGroup() : null;
      const rel = g && g.open;
      return (rel && ideIsTabPinned(g.id, rel)) ? true : '当前标签不是固定标签';
    }, run: () => { const g = ideGroup(); if (g && g.open) ideTabSetPinned(g.open, g.id, false); } },
    { title: '保持编辑器打开（关闭预览页签）', when: () => (typeof idePreviewEnabled === 'function' && idePreviewEnabled() ? true : '预览页签已关闭'), run: () => ideSetPreviewEnabled(false) },
    { title: '恢复预览页签（资源管理器单击进入预览）', when: () => (typeof idePreviewEnabled === 'function' && !idePreviewEnabled() ? true : '预览页签已开启'), run: () => ideSetPreviewEnabled(true) },
    { title: '切换：Quick Open 使用预览页签', run: () => ideTogglePreviewFromQuickOpen() },
    { title: '新建终端', key: 'Ctrl+Shift+`', hk: 'ide.terminalNew', run: () => ideTermNew() },
    { title: '添加批注（选中行）', key: 'Ctrl+Alt+M', hk: 'ed.addAnno', when: needFile, run: () => ideAnnoAdd() },
    { title: '显示批注面板', run: () => ideSwitchSide('annos') },
    { title: '全仓语义搜索', run: () => {
      ideSwitchSide('search');
      const c = document.querySelector('#ide-search-semantic'); if (c) c.checked = true;
      const i = document.querySelector('#ide-search-input'); if (i) i.focus();
    } },
    { title: '开始 / 继续调试', key: 'F5', hk: 'ide.debugStart', run: () => {
      if (state.debugActive && state.debugPaused) debugAction('continue');
      else debugStart();
    } },
    { title: '单步跳过', key: 'F10', hk: 'ide.debugNext', when: needDebug, run: () => debugAction('next') },
    { title: '单步进入', key: 'F11', hk: 'ide.debugIn', when: needDebug, run: () => debugAction('step_in') },
    { title: '单步跳出', key: 'Shift+F11', hk: 'ide.debugOut', when: needDebug, run: () => debugAction('step_out') },
    { title: '停止调试', key: 'Shift+F5', hk: 'ide.debugStop', when: needDebug, run: () => debugStop() },
    { title: '全局替换', run: () => {
      ideSwitchSide('search');
      const i = document.querySelector('#ide-replace-input'); if (i) i.focus();
    } },
    { title: '问题面板', key: 'Ctrl+Shift+M', hk: 'ed.problems', run: () => ideIntelToggle('problems', true) },
    { title: '文件大纲', key: 'Ctrl+Shift+O', hk: 'ed.outline', when: needFile, run: () => ideIntelToggle('outline', true) },
    { title: '转到定义', key: 'F12', hk: 'ed.gotoDef', when: needFile, run: () => ideIntelGoto('definition') },
    { title: '查找引用', key: 'Shift+F12', hk: 'ed.gotoRefs', when: needFile, run: () => ideIntelGoto('references') },
    { title: '重命名符号', key: 'F2', hk: 'ed.renameSymbol', when: needFile, run: () => ideRenameSymbol() },
    { title: 'AI 改写选中代码', key: 'Ctrl+I', hk: 'ed.inlineEdit', when: needSelection, run: () => ideInlineEditAI() },
    { title: 'AI 问问选中代码（多轮追问）', key: 'Ctrl+Alt+I', hk: 'ed.inlineAsk', when: needSelection, run: () => ideInlineAsk() },
    { title: '配置轻量模型（AI Tab 补全）', run: () => { if (window.gmOpenSettings) window.gmOpenSettings({ tab: 'chat' }); } },
    { title: '网页预览', key: 'Ctrl+Alt+V', hk: 'ed.htmlPreview', run: () => idePreviewPreviewHtml() },
    { title: 'Markdown 预览', key: 'Ctrl+Shift+V', hk: 'ed.mdPreview', when: needMd, run: () => ideMdToggle() },
    { title: 'Markdown 预览到侧边', hk: 'ide.mdPreviewSide', when: needMd, run: () => ideMdOpenToSide({ keepFocus: true, preferSource: true }) },
    { title: '打开快捷键设置', hk: 'ide.keybindings', run: () => {
      if (window.gmOpenSettings) window.gmOpenSettings({ tab: 'keys' });
      else if (typeof openModal === 'function') openModal({ tab: 'keys' });
    } },
    { title: 'Markdown：修正可自动修的问题', when: needMd, run: () => ideMdFixAll() },
    { title: '导出当前 Markdown 为 HTML', when: needMd, run: () => ideMdExportHtml() },
    { title: '导出当前 Markdown 为 PDF', when: needMd, run: () => ideMdExportPdf() },
    { title: '预览并导出 Markdown 为 HTML', when: needMd, run: () => ideMdPreviewExportHtml() },
    { title: '重新加载当前预览', when: () => (typeof idePreviewCanReload === 'function' && idePreviewCanReload() ? true : '当前没有可重新加载的预览'), run: () => idePreviewHostReloadActive() },
    { title: '关闭当前预览', when: () => (typeof idePreviewAnyOpen === 'function' && idePreviewAnyOpen() ? true : '当前没有打开的预览'), run: () => idePreviewHostCloseActive() },
    { title: '编译 LaTeX（生成 PDF）', key: 'Ctrl+Alt+B', hk: 'ed.texBuild', when: needTex, run: () => ideTexBuild() },
    { title: '打开当前 LaTeX 的 PDF', when: needTex, run: () => ideTexOpenPdf() },
    { title: '清理 LaTeX 辅助文件', when: needTex, run: () => ideTexClean() },
    { title: '运行当前文件 / 编译并运行', key: 'Ctrl+Alt+R', hk: 'ed.runFile', when: canRunFile, run: () => ideRunCurrent() },
    { title: '格式化文档', key: 'Shift+Alt+F', hk: 'ed.formatDoc', when: needFile, run: () => ideFormatDoc() },
    { title: 'Python：ruff 检查', when: needPy, run: () => ideRuffCheck() },
    { title: 'Python：运行当前文件', when: needPy, run: () => ideRunPython() },
    { title: '构建 C/C++（gcc）', when: () => (ideFileEnds(/\.(c|cc|cpp|cxx)$/i) ? true : '先打开 .c / .cpp 文件'), run: () => ideBuildC() },
    { title: 'C：语法检查（gcc）', when: needC, run: () => ideCCheck(state.ideOpen) },
    { title: '终端：中断当前命令', when: needTermAlive, run: () => ideTermInterrupt() },
    { title: '终端：清空当前终端', when: needTerm, run: () => ideTermClear() },
    { title: '终端：重启当前终端', when: needTerm, run: () => ideTermRestart() },
    { title: '终端：关闭当前终端', when: needTerm, run: () => ideTermClose() },
    { title: '终端：切换到下一个终端', when: () => (ideTerms.length > 1 ? true : '只有一个终端'), run: () => {
      const i = Math.max(0, ideTerms.indexOf(ideTermState));
      ideTermSetActive(ideTerms[(i + 1) % ideTerms.length], true);
    } },
    { title: '终端：切换到上一个终端', when: () => (ideTerms.length > 1 ? true : '只有一个终端'), run: () => {
      const i = ideTerms.indexOf(ideTermState);
      ideTermSetActive(ideTerms[(i - 1 + ideTerms.length) % ideTerms.length], true);
    } },
    { title: '显示资源管理器', hk: 'ide.viewExplorer', run: () => ideSwitchSide('explorer') },
    { title: '收起 / 展开文件管理区', key: 'Ctrl+B', hk: 'ide.sidebar', run: () => ideToggleSidebar() },
    { title: '打开 / 关闭底部面板', key: 'Ctrl+J', hk: 'ide.panel', run: () => {
      if (window.ideBottom && window.ideBottom.toggle) window.ideBottom.toggle();
    } },
    { title: '最大化 / 还原底部面板', run: () => {
      if (window.ideBottom && window.ideBottom.maxToggle) window.ideBottom.maxToggle();
    } },
    { title: '重新打开关闭的编辑器', key: 'Ctrl+Shift+T', hk: 'ide.reopen', run: () => ideReopenClosed() },
    { title: '后退（上一个文件）', key: 'Alt+←', hk: 'ide.navBack', run: () => ideNavGo(-1) },
    { title: '前进（下一个文件）', key: 'Alt+→', hk: 'ide.navForward', run: () => ideNavGo(1) },
    { title: '下一个问题', key: 'F8', hk: 'ide.nextProblem', run: () => ideProblemJump(1) },
    { title: '上一个问题', key: 'Shift+F8', hk: 'ide.prevProblem', run: () => ideProblemJump(-1) },
    { title: 'Zen 模式（专注编辑）', key: 'Ctrl+Alt+Z', hk: 'ide.zen', run: () => ideZenToggle() },
    { title: '显示 / 隐藏面包屑', run: () => ideToggleCrumbs() },
    { title: '拆分编辑器向右', key: 'Ctrl+\\', hk: 'ide.split', when: () => (typeof ideLayoutSplit === 'function' ? true : '当前不支持'), run: () => ideSplitToggle() },
    { title: '拆分编辑器向下', run: () => ideLayoutSplit(state.ideActiveGroup, 'down') },
    { title: '拆分编辑器向左', run: () => ideLayoutSplit(state.ideActiveGroup, 'left') },
    { title: '拆分编辑器向上', run: () => ideLayoutSplit(state.ideActiveGroup, 'up') },
    { title: '聚焦第 1 个编辑组', hk: 'ide.group1', run: () => ideFocusGroupByIndex(0) },
    { title: '聚焦第 2 个编辑组', hk: 'ide.group2', run: () => ideFocusGroupByIndex(1) },
    { title: '聚焦第 3 个编辑组', hk: 'ide.group3', run: () => ideFocusGroupByIndex(2) },
    { title: '聚焦第 4 个编辑组', hk: 'ide.group4', run: () => ideFocusGroupByIndex(3) },
    { title: '合并到相邻编辑组', when: () => (ideLayoutLeafIds().length > 1 ? true : '当前只有一个编辑组'), run: () => ideLayoutJoinGroup(state.ideActiveGroup) },
    { title: '关闭当前编辑组', when: () => (ideLayoutLeafIds().length > 1 ? true : '当前只有一个编辑组'), run: () => ideLayoutCloseGroup(state.ideActiveGroup) },
    { title: '最大化 / 还原当前编辑组', run: () => ideLayoutToggleMaximize(state.ideActiveGroup) },
    { title: '锁定 / 解锁当前编辑组', run: () => ideLayoutToggleLock(state.ideActiveGroup) },
    { title: '编辑器布局：单组', run: () => ideLayoutApplyPreset('single') },
    { title: '编辑器布局：两列', run: () => ideLayoutApplyPreset('two-col') },
    { title: '编辑器布局：三列', run: () => ideLayoutApplyPreset('three-col') },
    { title: '编辑器布局：两行', run: () => ideLayoutApplyPreset('two-row') },
    { title: '编辑器布局：2×2 网格', run: () => ideLayoutApplyPreset('grid-2x2') },
    { title: '合并全部编辑组（取消拆分）', when: () => (ideSplitOn() ? true : '当前没有拆分'), run: () => ideSplitToggle(false) },
    { title: '在侧边打开当前文件', when: needFile, run: () => ideOpenToSide(state.ideOpen) },
    { title: '显示搜索', key: 'Ctrl+Shift+F', hk: 'ide.viewSearch', run: () => ideSwitchSide('search') },
    { title: '显示源代码管理', key: 'Ctrl+Shift+G', hk: 'ide.viewGit', run: () => ideSwitchSide('git') },
    { title: '显示运行和调试', key: 'Ctrl+Shift+D', hk: 'ide.viewDebug', run: () => ideSwitchSide('debug') },
    { title: '显示开发工具', key: 'Ctrl+Shift+X', hk: 'ide.viewTools', run: () => { ideSwitchSide('tools'); ideToolsRefresh(true); } },
    { title: '折叠 / 展开 AI 对话', key: 'Ctrl+Alt+J', hk: 'ide.chatFold', run: () => ideChatToggleFold() },
    { title: '打开 / 关闭终端', key: 'Ctrl+`', hk: 'ide.terminal', run: () => ideTermToggle() },
    { title: '查看 AI 对当前文件的改动', when: needFile, run: () => ideShowDiff(state.ideOpen) },
    { title: '审阅：接受当前改动', hk: 'ide.reviewAccept', when: reviewCanAi, run: () => ideReviewSettle('accept') },
    { title: '审阅：拒绝当前改动', hk: 'ide.reviewReject', when: reviewCanAi, run: () => ideReviewSettle('undo') },
    { title: '审阅：全部接受', hk: 'ide.reviewAcceptAll', when: reviewCanAi, run: () => GMIDE.review.settleAll('accept') },
    { title: '审阅：全部拒绝（确认）', hk: 'ide.reviewRejectAll', when: reviewCanAi, run: () => GMIDE.review.settleAll('undo') },
    { title: '审阅：下一处（hunk）', hk: 'ide.reviewNext', when: reviewOpen, run: () => GMIDE.review.stepHunk(1) },
    { title: '审阅：上一处（hunk）', hk: 'ide.reviewPrev', when: reviewOpen, run: () => GMIDE.review.stepHunk(-1) },
    { title: '审阅：AI 摘要（折叠 / 展开）', hk: 'ide.reviewSummary', when: reviewOpen, run: () => GMIDE.review.summary() },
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

  /* 子序列模糊匹配：ideFuzzyScoreLower 假定入参已小写；与全局命令中心共用 gmSearch。 */
  function fuzzyScoreLower(t, q) {
    if (window.gmSearch && typeof window.gmSearch.fuzzyScoreLower === 'function') {
      return window.gmSearch.fuzzyScoreLower(t, q);
    }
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
    if (window.gmSearch && typeof window.gmSearch.fuzzyScore === 'function') {
      return window.gmSearch.fuzzyScore(text, query);
    }
    return fuzzyScoreLower(String(text || '').toLowerCase(), String(query || '').toLowerCase());
  }

  /* 最近使用：无查询时 MRU 分组置顶；有查询时只做加权，不压过强匹配。
     存储与写入统一走命令中心（GMIDE.commands.mruList / noteMru），菜单 / 工具栏 / 快捷键共用。 */
  function mruList() {
    if (typeof K.commands.mruList === 'function') return K.commands.mruList();
    const v = K.storage.readJson('gm.ide.cmdMru', []);
    return Array.isArray(v) ? v : [];
  }
  function mruPush(title) {
    if (!title) return;
    if (typeof K.commands.noteMru === 'function') K.commands.noteMru(title);
    else {
      const list = mruList().filter((x) => x !== title);
      list.unshift(title);
      K.storage.writeJson('gm.ide.cmdMru', list.slice(0, 12));
    }
  }

  function isPaletteOpen() {
    const box = document.querySelector('#ide-cmd');
    return !!box && !box.classList.contains('hidden');
  }
  let _prevFocus = null;
  let _fromRun = false;
  function restoreFocus(node) {
    if (!node || !node.isConnected) return;
    if (node.closest && node.closest('.hidden')) return;
    try { node.focus({ preventScroll: true }); } catch (e) { try { node.focus(); } catch (e2) { /* 忽略 */ } }
  }
  function bindListEvents(box) {
    if (!box || box.dataset.gmBound === '1') return;
    box.dataset.gmBound = '1';
    box.addEventListener('click', (e) => {
      const clr = e.target && e.target.closest ? e.target.closest('.ide-cmd-clear') : null;
      if (clr) {
        const inp = document.querySelector('#ide-cmd-input');
        if (inp) { inp.value = ''; inp.focus(); idePaletteRender('', false); }
        return;
      }
      const row = e.target && e.target.closest ? e.target.closest('.ide-cmd-item') : null;
      if (row) idePaletteRun(Number(row.dataset.i));
    });
  }
  function escCmd(v) { return escapeHtml(v); }
  function activeRow(box) {
    return box ? box.querySelector('.ide-cmd-item.active') : null;
  }
  function updateFooter(sel) {
    const st = store.get();
    const items = st.items || [];
    const item = items[sel];
    const hintEl = document.querySelector('#ide-cmd-hint');
    const countEl = document.querySelector('#ide-cmd-count');
    if (hintEl) {
      const inp = document.getElementById('ide-cmd-input');
      const qv = inp ? String(inp.value || '') : '';
      const canSide = st.mode !== 'cmd' && !/^>\s?/.test(qv);
      hintEl.textContent = item && item.disabled
        ? ('不可用：' + (item.reason || '当前不可用') + ' · Esc 关闭')
        : ('↑↓ 选择 · Enter 执行' + (canSide ? ' · Ctrl+Enter 侧边打开' : '') + ' · Esc 关闭');
    }
    if (countEl) {
      if (!items.length) countEl.textContent = '无匹配';
      else {
        const dis = items.reduce((n, x) => n + (x && x.disabled ? 1 : 0), 0);
        countEl.textContent = items.length + ' 项' + (dis ? ' · ' + dis + ' 项不可用' : '');
      }
    }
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
    updateFooter(sel);
  }
  function renderRows(box, items, sel) {
    if (!items.length) {
      box.innerHTML = '<div class="ide-empty"><span>无匹配命令</span><button type="button" class="ide-btn ide-cmd-clear">清空搜索</button></div>';
      return;
    }
    const counts = {};
    items.forEach((c) => {
      const g = c.group || '';
      if (!g) return;
      const r = counts[g] || (counts[g] = { enabled: 0, disabled: 0 });
      if (c.disabled) r.disabled += 1; else r.enabled += 1;
    });
    let html = '';
    let lastGroup = '';
    items.forEach((c, i) => {
      const group = c.group || '';
      if (group && group !== lastGroup) {
        const cnt = counts[group];
        const label = cnt ? (group + ' · ' + cnt.enabled + '/' + (cnt.enabled + cnt.disabled) + ' 可用') : group;
        html += '<div class="ide-cmd-group" role="presentation">' + escCmd(label) + '</div>';
        lastGroup = group;
      }
      html += '<div class="ide-cmd-item' + (i === sel ? ' active' : '') + (c.disabled ? ' disabled' : '')
        + '" id="ide-cmd-opt-' + i + '" role="option" aria-selected="' + (i === sel ? 'true' : 'false')
        + '" data-i="' + i + '"' + (c.disabled ? ' aria-disabled="true"' : '') + '>'
        + '<span class="ide-cmd-title">' + escCmd(c.title) + '</span>'
        + (c.meta ? '<span class="ide-cmd-meta">' + escCmd(c.meta) + '</span>' : '')
        + (c.key ? '<span class="ide-cmd-key">' + escCmd(c.key) + '</span>' : '') + '</div>';
    });
    box.innerHTML = html;
  }
  /* 快捷键展示与 HK_DEFS 同源：用户改键 / 解绑后，命令面板下次渲染立即反映。 */
  function shortcutText(c) {
    if (!c || !c.hk) return (c && c.key) || '';
    return (typeof ideHkText === 'function' ? ideHkText(c.hk) : '') || c.key || '';
  }
  function cmdItem(entry, group) {
    const c = entry.c;
    const av = entry.av || { enabled: true, reason: '' };
    return {
      title: c.title,
      key: shortcutText(c),
      meta: av.enabled ? '' : ('不可用：' + (av.reason || '当前不可用')),
      disabled: !av.enabled,
      reason: av.reason || '',
      mru: c.title,
      run: c.run,
      group: group || '',
    };
  }
  function buildCommandItems(query) {
    const all = K.commands.all();
    const mru = mruList();
    const resolve = typeof K.commands.resolve === 'function'
      ? K.commands.resolve : (() => ({ enabled: true, reason: '' }));
    const entries = all.map((c, idx) => ({
      c: c, idx: idx, av: resolve(c), mi: mru.indexOf(c.title),
    }));
    if (!query) {
      const out = [];
      const used = new Set();
      mru.forEach((title) => {
        const e = entries.find((x) => x.c.title === title);
        if (!e || used.has(e)) return;
        used.add(e);
        out.push(cmdItem(e, '最近使用'));
      });
      const ctxTitles = contextCommandTitles();
      ctxTitles.forEach((title) => {
        const e = entries.find((x) => x.c.title === title);
        if (!e || used.has(e) || !e.av.enabled) return;
        used.add(e);
        out.push(cmdItem(e, '当前上下文'));
      });
      const rest = entries.filter((e) => !used.has(e))
        .sort((a, b) => cmdGroupIndex(a.c.title) - cmdGroupIndex(b.c.title) || a.idx - b.idx);
      rest.forEach((e) => out.push(cmdItem(e, cmdGroupOf(e.c.title))));
      return out.slice(0, 80);
    }
    const q = String(query);
    return entries.map((e) => {
      const score = fuzzyScore(e.c.title, q);
      if (score < 0) return null;
      const total = score + (e.mi >= 0 ? Math.max(6, 24 - e.mi * 2) : 0);
      return { e: e, total: total, score: score };
    }).filter(Boolean)
      .sort((a, b) => cmdGroupIndex(a.e.c.title) - cmdGroupIndex(b.e.c.title)
        || b.total - a.total
        || (a.e.av.enabled === b.e.av.enabled ? 0 : (a.e.av.enabled ? -1 : 1))
        || b.score - a.score || a.e.idx - b.e.idx)
      .slice(0, 80)
      .map((x) => cmdItem(x.e, cmdGroupOf(x.e.c.title)));
  }
  function ideOpenFromQuickOpen(p, side) {
    if (side && typeof ideOpenToSide === 'function') {
      const from = state.ideActiveGroup || 'left';
      return ideOpenToSide(p, from);
    }
    const preview = typeof idePreviewFromQuickOpenEnabled === 'function' && idePreviewFromQuickOpenEnabled();
    return openIdeFile(p, preview ? { preview: true } : undefined);
  }
  function ideQuickOpenSide(rel, line) {
    if (!rel || typeof ideOpenToSide !== 'function') return;
    const from = state.ideActiveGroup || 'left';
    Promise.resolve(ideOpenToSide(rel, from)).then(() => {
      if (line && typeof ideRevealLine === 'function') {
        try { ideRevealLine(rel, line); } catch (e) { /* 忽略 */ }
      }
    }).catch(() => { /* 打开失败由 openIdeFile 提示 */ });
  }
  function placeholderFor(mode) {
    if (mode === 'cmd') return '输入命令…';
    if (mode === 'symbol') return '输入符号名…';
    if (mode === 'line') return '输入行号…';
    return '输入文件名快速打开…（@ 符号 / : 行号 / > 命令）';
  }

  let paletteOv = null;   // UX-09：IDE 命令面板的浮层句柄
  function idePaletteOpen(mode) {
    const m = mode || 'file';
    const wasOpen = isPaletteOpen();
    if (!wasOpen && !_fromRun) {
      const a = document.activeElement;
      _prevFocus = (a && a !== document.body && !(a.closest && a.closest('#ide-cmd'))) ? a : null;
    }
    store.patch({ open: true, mode: m, sel: 0, items: [] });
    const box = document.querySelector('#ide-cmd');
    const inp = document.querySelector('#ide-cmd-input');
    if (!box || !inp) return;
    if (typeof ideProbe === 'function') ideProbe('palette.open', { mode: m });
    box.classList.remove('hidden');
    inp.value = '';
    inp.placeholder = placeholderFor(m);
    inp.setAttribute('aria-expanded', 'true');
    inp.removeAttribute('aria-activedescendant');
    inp.focus();
    idePaletteRender('', false);
    if (window.gmOverlay && (!paletteOv || paletteOv.isClosed())) {
      paletteOv = window.gmOverlay.open({
        id: 'ide-cmd', root: box, panel: box, initial: inp,
        trap: true, inert: false, esc: true,
        onClose: () => { paletteOv = null; idePaletteClose(true); },
      });
    }
  }
  function idePaletteClose(restorePrevFocus) {
    if (paletteOv && !paletteOv.isClosed()) {
      const h = paletteOv;
      paletteOv = null;
      h.onClose = null;
      h.close('api');
    }
    paletteOv = null;
    const b = document.querySelector('#ide-cmd');
    if (b) b.classList.add('hidden');
    const inp = document.querySelector('#ide-cmd-input');
    if (inp) inp.setAttribute('aria-expanded', 'false');
    store.patch({ open: false });
    if (restorePrevFocus !== false) {
      const p = _prevFocus;
      _prevFocus = null;
      restoreFocus(p);
    }
    if (typeof ideProbe === 'function') ideProbe('palette.close', { restored: restorePrevFocus !== false });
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
    const listLabel = mode === 'cmd' ? '命令' : (mode === 'symbol' ? '符号' : (mode === 'line' ? '行号' : '文件'));
    box.setAttribute('aria-label', listLabel + '列表');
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
          sideRun: () => {
            const ed = state.ideEditor;
            const model = ed && ed.getModel();
            const line = Math.min(model ? model.getLineCount() : n, n);
            ideQuickOpenSide(state.ideOpen, line);
          },
        }];
      }
    } else if (mode === 'symbol') {
      const syms = (typeof ideFileSymbolsNow === 'function' ? ideFileSymbolsNow() : [])
        .map((s) => ({ s: s, score: fuzzyScore(s.name, query) }))
        .filter((x) => x.score >= 0).sort((a, b) => b.score - a.score || a.s.line - b.s.line)
        .slice(0, 80);
      items = syms.map((x) => ({
        title: x.s.name, key: 'L' + x.s.line, run: () => {
          const ed = state.ideEditor;
          if (!ed) return;
          ed.revealLineInCenter(x.s.line);
          ed.setPosition({ lineNumber: x.s.line, column: 1 });
          ed.focus();
        },
        sideRun: () => ideQuickOpenSide(state.ideOpen, x.s.line),
      }));
    } else if (mode === 'cmd') {
      items = buildCommandItems(query);
    } else {
      const sid = state.sessions.current;
      const rev = Number(state.ideTreeRev) || 0;
      const c = state.ideFileIndexCache;
      const idx = (c && c.sid === sid && c.rev === rev) ? c : null;
      if (!idx) {
        store.patch({ items: [], sel: 0 });
        clear(box);
        box.appendChild(el('div', { class: 'ide-empty', text: '正在读取文件列表…' }));
        updateFooter(0);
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
        const seen = new Set();
        recent.slice(0, 60).forEach((p) => {
          if (seen.has(p) || items.length >= 60) return;
          seen.add(p);
          items.push({ title: p, run: () => ideOpenFromQuickOpen(p), sideRun: () => ideOpenFromQuickOpen(p, true), group: '最近打开' });
        });
        for (let i = 0; i < files.length && items.length < 60; i += 1) {
          const p = files[i];
          if (seen.has(p)) continue;
          seen.add(p);
          items.push({ title: p, run: () => ideOpenFromQuickOpen(p), sideRun: () => ideOpenFromQuickOpen(p, true), group: '全部文件' });
        }
      } else {
        const ql = String(query).toLowerCase();
        items = files.map((p, i) => ({ p: p, score: fuzzyScoreLower(idx.lower[i], ql) }))
          .filter((x) => x.score >= 0).sort((a, b) => b.score - a.score || a.p.length - b.p.length)
          .slice(0, 60).map((x) => ({ title: x.p, run: () => ideOpenFromQuickOpen(x.p), sideRun: () => ideOpenFromQuickOpen(x.p, true) }));
      }
    }
    let sel = keepSelection ? store.get().sel : 0;
    if (sel >= items.length) sel = 0;
    store.patch({ items: items, sel: sel });
    renderRows(box, items, sel);
    syncActive(box, inp, sel);
  }
  function idePaletteRun(i, opts) {
    const st = store.get();
    const idx = (typeof i === 'number' && Number.isFinite(i)) ? i : st.sel;
    const it = (st.items || [])[idx];
    if (!it) return;
    if (it.disabled) {
      if (typeof toast === 'function') toast('不可用：' + (it.reason || '当前不可用'), 'error');
      return;
    }
    const prev = _prevFocus;
    _fromRun = true;
    const side = !!(opts && opts.side);
    idePaletteClose(false);
    try {
      if (it.mru) mruPush(it.mru);
      if (side && typeof it.sideRun === 'function') it.sideRun(); else it.run();
    } catch (e) { /* 保持旧行为：命令失败不影响界面 */ }
    setTimeout(() => {
      _fromRun = false;
      if (isPaletteOpen()) return;               // 命令又打开了面板（如切到快速打开）：沿用原焦点
      _prevFocus = null;
      const ae = document.activeElement;
      // 关闭后焦点通常回到 body；若页面还没重排（输入框仍残留焦点），也视为「动作未主动聚焦」并归还。
      if (!ae || ae === document.body || (ae.closest && ae.closest('#ide-cmd'))) restoreFocus(prev);
    }, 0);
  }

  /* 快捷键 HUD：复用全局 ? 面板，并保证改键后重新按当前 HK_DEFS 渲染。 */
  function ideHudToggle(force) {
    const panel = document.getElementById('hk-panel');
    if (!panel) return false;
    const open = typeof force === 'boolean' ? force : panel.classList.contains('hidden');
    if (open) {
      if (typeof hkRenderAll === 'function') { try { hkRenderAll(); } catch (e) { /* 忽略 */ } }
      if (typeof hkPanelOpen === 'function') hkPanelOpen(true);
      else panel.classList.remove('hidden');
    } else if (typeof hkPanelOpen === 'function') hkPanelOpen(false);
    else panel.classList.add('hidden');
    return open;
  }
  const IDE_GUIDE_KEY = 'gm.ide.guideSeen.v1';
  function ideGuideShow(force) {
    const box = document.getElementById('ide-guide');
    if (!box) return false;
    if (!force && K.storage.readString(IDE_GUIDE_KEY, '') === '1') return false;
    const body = document.getElementById('ide-guide-keys');
    if (body) {
      const k = (id, fb) => (typeof ideHkText === 'function' && ideHkText(id)) || fb;
      body.textContent = k('ide.open', 'Ctrl+P') + ' 快速打开 · ' + k('ide.palette', 'Ctrl+Shift+P') + ' 命令面板 · '
        + k('global.help', '?') + ' 快捷键 HUD · ' + k('ide.save', 'Ctrl+S') + ' 保存。审阅术语：保留 = 接受改动，撤销 = 拒绝改动。';
    }
    box.classList.remove('hidden');
    return true;
  }
  function ideGuideDismiss() {
    const box = document.getElementById('ide-guide');
    if (box) box.classList.add('hidden');
    K.storage.writeString(IDE_GUIDE_KEY, '1');
  }
  function ideGuideMaybeShow() { return ideGuideShow(false); }
  window.ideHudToggle = ideHudToggle;
  window.ideGuideShow = ideGuideShow;
  window.ideGuideDismiss = ideGuideDismiss;
  window.ideGuideMaybeShow = ideGuideMaybeShow;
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
    shortcutText: shortcutText,
    hudToggle: ideHudToggle,
    guideShow: ideGuideShow,
    guideDismiss: ideGuideDismiss,
  };
})();
