'use strict';
/* ============================================================
   第三方库异步就绪后的「补齐渲染」
   （首屏不等 CDN；库到位后再补公式 / 代码高亮 / 图表 / 图谱）
   ============================================================ */
function onLibReady(name) {
  if (name === 'katex') { upgradeMath(); return; }
  if (name === 'hljs') { upgradeCode(); return; }
  if (name === 'echarts') {
    const m = $('#usage-modal');
    if (isOpen(m)) {
      if (typeof usageRedrawCharts === 'function') usageRedrawCharts();
      else if (typeof openUsage === 'function') openUsage('day7');
    }
    return;
  }
  if (name === 'vis') {
    const m = $('#kb-modal');
    if (isOpen(m) && state.kbData) drawKbGraph();
  }
}
window.__onLibReady = onLibReady;
/* 按需加载工具入口（UX-01）：知识库 / 笔记分组未加载时先拦截点击，拉取并完成绑定后再放行。 */
function bindLazyTool(sel, group, label, hook, ready) {
  const btn = document.querySelector(sel);
  if (!btn) return;
  const isReady = function () {
    return (typeof ready === 'function' ? ready() : true) && typeof window[hook] === 'function';
  };
  if (isReady()) {
    try { window[hook](); } catch (e) { /* 忽略 */ }
    return;
  }
  btn.addEventListener('click', function (e) {
    if (isReady()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (btn.dataset.lazyLoading === '1') return;
    btn.dataset.lazyLoading = '1';
    if (typeof toast === 'function') toast('正在加载' + label + '…');
    const load = (typeof window.gmLoadGroup === 'function') ? window.gmLoadGroup(group) : Promise.resolve();
    load.then(function () {
      delete btn.dataset.lazyLoading;
      if (typeof window[hook] === 'function' && !isReady()) { try { window[hook](); } catch (err) { /* 忽略 */ } }
      const again = document.querySelector(sel);
      if (again) again.click();
    }).catch(function (err) {
      delete btn.dataset.lazyLoading;
      if (typeof toast === 'function') {
        toast(label + '加载失败：' + ((err && err.message) || err), 'error', {
          action: { label: '重试', run: function () { btn.click(); } },
        });
      }
    });
  }, true);
}
/* 轨迹回放按需加载：保留 window.openTrajectory 入口，首次调用先拉 trajectory 组（css + js）再打开。
   trajectory.js 加载后会用自己的实现覆盖这个包装函数；此后调用直接走真实实现。 */
if (typeof window.openTrajectory !== 'function') {
  window.openTrajectory = function (opts) {
    const load = (typeof window.gmLoadGroup === 'function')
      ? window.gmLoadGroup('trajectory')
      : Promise.resolve();
    return load.then(() => (typeof window.openTrajectory === 'function' ? window.openTrajectory(opts) : undefined
    )).catch((e) => {
      if (typeof toast === 'function') {
        toast('轨迹回放加载失败：' + ((e && e.message) || e), 'error', {
          action: { label: '重试', run: () => { window.openTrajectory(opts); } },
        });
      }
    });
  };
}
/* 分享面板按需加载：同样保留 window.openSharePanel 入口，首次点击再拉 share.js。 */
if (typeof window.openSharePanel !== 'function') {
  window.openSharePanel = function (index) {
    const load = (typeof window.gmLoadGroup === 'function')
      ? window.gmLoadGroup('share')
      : Promise.resolve();
    return load.then(() => (typeof window.openSharePanel === 'function' ? window.openSharePanel(index) : undefined
    )).catch((e) => {
      if (typeof toast === 'function') {
        toast('分享面板加载失败：' + ((e && e.message) || e), 'error', {
          action: { label: '重试', run: () => { window.openSharePanel(index); } },
        });
      }
    });
  };
}
/* 应用顶栏里的窗口控制（仅 Electron 壳）：按钮走 preload 暴露的 window.gmWin。
   双击拖动区 = 最大化 / 还原；最大化状态由壳推送，用来切换「最大化 / 还原」图标。 */
function bindTitlebar() {
  const w = window.gmWin;
  if (!w) return;
  const min = $('#tb-min');
  const max = $('#tb-max');
  const close = $('#tb-close');
  if (min) min.onclick = () => w.minimize();
  if (max) max.onclick = () => w.toggleMaximize();
  if (close) close.onclick = () => w.close();
  const bar = $('#app-topbar');
  if (bar) {
    bar.addEventListener('dblclick', (e) => {
      if (e.target && e.target.closest && e.target.closest('.tb-actions, button, a, input, select, .topbar-cmd')) return;
      w.toggleMaximize();
    });
  }
  const applyMaxState = (on) => {
    if (!max) return;
    const use = max.querySelector('use');
    if (use) use.setAttribute('href', on ? '#i-win-restore' : '#i-win-max');
    max.title = on ? '还原' : '最大化';
    max.setAttribute('aria-label', max.title);
  };
  if (max && typeof w.onMaximized === 'function') w.onMaximized(applyMaxState);
  // 启动时主进程的首次 win:maximized 可能在页面注册监听前就发出了（例如首屏还要等 /api/state），
  // 这里主动问一次当前状态，保证最大化启动时图标立即显示「还原」。
  if (max && typeof w.isMaximized === 'function') {
    Promise.resolve(w.isMaximized()).then((on) => applyMaxState(!!on)).catch(() => {});
  }
}
function upgradeMath() {
  if (!window.katex) return;
  document.querySelectorAll('code.math-pending').forEach((el) => {
    const tex = el.getAttribute('data-tex') || '';
    const display = el.getAttribute('data-display') === '1';
    try {
      const tmp = document.createElement('span');
      tmp.innerHTML = katex.renderToString(tex, {
        displayMode: display, throwOnError: false, strict: false,
      });
      if (tmp.firstChild) {
        const node = tmp.firstChild;
        const line = el.getAttribute('data-src-line');
        if (line) node.setAttribute('data-src-line', line);
        const mdBody = el.closest ? el.closest('.ide-md-body') : null;
        el.replaceWith(node);
        // 公式节点被替换：清掉 Markdown 滚动同步的块缓存，下次按新节点重建
        if (mdBody) mdBody._mdSyncBlocks = null;
      }
    } catch (e) { }
  });
  // 缓存里可能还留着 math-pending 的 HTML；清掉，后续重渲染直接出公式
  try {
    if (typeof clearMarkdownCache === 'function') clearMarkdownCache();
  } catch (e) { }
}
// 消息重新渲染时可能再次插入 math-pending（尤其是 KaTeX 晚于首屏加载）。
// 监听 #chat，发现新的待渲染公式就补一次。
let _mathUpgradeTimer = null;
function scheduleMathUpgrade() {
  if (!window.katex) {
    // katex 改成按需加载：看到待渲染公式就去拉，就绪后 __onLibReady 会再调 upgradeMath
    try {
      if (typeof window.loadLazyLib === 'function') window.loadLazyLib('katex');
    } catch (e) { /* 忽略 */ }
    return;
  }
  clearTimeout(_mathUpgradeTimer);
  _mathUpgradeTimer = setTimeout(upgradeMath, 30);
}
function watchMathNodes() {
  if (typeof MutationObserver === 'undefined') return;
  const obs = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (!node || node.nodeType !== 1) continue;
        const hit = (node.matches && node.matches('code.math-pending'))
          || (node.querySelector && node.querySelector('code.math-pending'));
        if (hit) { scheduleMathUpgrade(); return; }
      }
    }
  });
  const chatEl = document.getElementById('chat');
  if (chatEl) obs.observe(chatEl, { childList: true, subtree: true });
}
function upgradeCode() {
  /* hljs 就绪后交给 rich-media.js 的视口增强器：已经在视口里的代码块会立刻上色，
     视口外的等滚到再处理。**不要**在这里整窗高亮（那等于把按需高亮又改回全量，
     首屏 14 个代码块会被一次性刷成上万 span）。 */
  if (window.enhanceRichMedia) window.enhanceRichMedia(document);
}
/* Ctrl+Shift+V（Solo）：切换 AI 回复的「渲染 / 源码」。
   有选区时用选区所在的那条；否则用最后一条 AI 回复。 */
function toggleChatRenderByKey() {
  const rows = Array.prototype.slice.call(document.querySelectorAll('#chat .msg.ai[data-idx]'));
  if (!rows.length) { toast('还没有可切换的 AI 回复'); return; }
  let row = null;
  try {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && !sel.isCollapsed) {
      let node = sel.getRangeAt(0).startContainer;
      while (node && node !== document) {
        if (node.nodeType === 1 && node.classList && node.classList.contains('msg')) break;
        node = node.parentNode;
      }
      if (node && node.nodeType === 1 && node.classList.contains('ai') && node.dataset.idx !== undefined) row = node;
    }
  } catch (e) { /* 读不到选区就退回最后一条 */ }
  if (!row) row = rows[rows.length - 1];
  if (typeof row._raw !== 'string' || !row._content) {
    toast('这条回复暂不支持源码视图');
    return;
  }
  toggleRawView(row);
}
/* ============================================================
   独立缩放：编辑器（Monaco 字号）与主聊天框（CSS zoom）互不影响
   ------------------------------------------------------------
   · Ctrl+滚轮：鼠标在编辑器上缩编辑器，在对话栏上缩对话；
   · Ctrl+Alt+= / - / 0：编辑器；
   · Ctrl+Shift+= / - / 0：对话；
   · 状态栏 / 输入区下方的小控件也可点，点百分比恢复 100%。
   页面整体缩放仍由 Electron 的 Ctrl+= / Ctrl+- 处理（与两者叠加）。
   ============================================================ */
const ZOOM_MIN = 0.8;
const ZOOM_MAX = 2;
const ZOOM_STEP = 0.1;
let _zoomWheelAt = 0;
let _zoomSavePatch = {};
let _zoomSaveTimer = 0;
function clampZoom(z) {
  const n = Number(z);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.round(Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, n)) * 10) / 10;
}
function chatZoomValue() {
  return clampZoom(state.config && state.config.chat_zoom);
}
function editorZoomValue() {
  return clampZoom(state.config && state.config.ide_editor_zoom);
}
function updateZoomUI() {
  const ec = document.getElementById('ide-status-zoom-val');
  const cc = document.getElementById('chat-zoom-val');
  if (ec) ec.textContent = Math.round(editorZoomValue() * 100) + '%';
  if (cc) cc.textContent = Math.round(chatZoomValue() * 100) + '%';
}
function persistZoom(key, value) {
  state.config = Object.assign({}, state.config || {}, { [key]: value });
  _zoomSavePatch[key] = value;
  clearTimeout(_zoomSaveTimer);
  _zoomSaveTimer = setTimeout(() => {
    const patch = _zoomSavePatch;
    _zoomSavePatch = {};
    if (Object.keys(patch).length) api('/api/config', patch).catch(() => {});
  }, 250);
}
function applyChatZoom() {
  const z = chatZoomValue();
  document.documentElement.style.setProperty('--chat-zoom', String(z));
  updateZoomUI();
  if (typeof scrollToBottom === 'function') scrollToBottom(true);
}
/* ============================================================
   视觉舒适度：全局字号 / 行高 / 密度 / 护眼色温
   ------------------------------------------------------------
   只改 <html> 上的缩放变量与 data-eye-care，观感由 tokens.css / ui.css 消费；
   不碰编辑器字号、聊天缩放（--chat-zoom）和阅读器各自的设置。
   设置页保存后由 data.js 调用；启动时在 init() 里调用一次。
   ============================================================ */
function clampVisual(v, lo, hi, def) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(lo, Math.min(hi, n));
}
function applyEyeCare(mode) {
  const m = mode === 'soft' || mode === 'strong' ? mode : 'off';
  document.documentElement.setAttribute('data-eye-care', m);
  let layer = document.getElementById('eye-care-layer');
  if (m === 'off') {
    if (layer) layer.remove();
    return;
  }
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'eye-care-layer';
    layer.setAttribute('aria-hidden', 'true');
    document.body.appendChild(layer);
  }
}
/* 场景化护眼：手动优先；手动为 off 时才由「阅读器 / 夜间时段」兜底。
   阅读器开关由 reader.js 在 open / close 时回调 refreshEyeCare()。 */
let _eyeCareClock = 0;
let _eyeBreakClock = 0;
let _eyeNightOn = false;
let _eyeBreakOn = false;
function readerPanelOpen() {
  if (window.Reader && typeof window.Reader.isOpenAny === 'function') {
    try { return window.Reader.isOpenAny(); } catch (e) { /* 忽略 */ }
  }
  return Array.from(document.querySelectorAll('.rd-root')).some((r) => !r.classList.contains('hidden'));
}
function isNightNow() {
  const h = new Date().getHours();
  return h >= 22 || h < 7;
}
function effectiveEyeCare(c) {
  const base = c.eye_care;
  if (base === 'soft' || base === 'strong') return base;
  if (c.reader_auto_eye_care && readerPanelOpen()) return 'soft';
  if (c.eye_care_night_enabled && isNightNow()) return 'soft';
  return 'off';
}
/** 重新计算当前应显示的护眼档位（配置保存、阅读器开关、夜间切换都调它）。 */
function refreshEyeCare() {
  applyEyeCare(effectiveEyeCare(state.config || {}));
}
function syncVisualTimers(c) {
  const night = !!c.eye_care_night_enabled;
  if (night !== _eyeNightOn) {
    clearInterval(_eyeCareClock);
    _eyeCareClock = 0;
    _eyeNightOn = night;
    if (night) _eyeCareClock = setInterval(refreshEyeCare, 60 * 1000);
  }
  const brk = !!c.eye_break_reminder;
  if (brk !== _eyeBreakOn) {
    clearInterval(_eyeBreakClock);
    _eyeBreakClock = 0;
    _eyeBreakOn = brk;
    if (brk) {
      _eyeBreakClock = setInterval(() => {
        // 只在真正看着窗口时提醒；挂后台 / 最小化时不累积打扰
        if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
        if (typeof toast === 'function') toast('看远处 20 秒，让眼睛休息一下');
      }, 20 * 60 * 1000);
    }
  }
}
function applyReaderFont() {
  if (window.Reader && typeof window.Reader.applyPrefs === 'function') {
    try { window.Reader.applyPrefs(); } catch (e) { /* 阅读器未创建 */ }
  }
}
function applyVisualPrefs(cfg) {
  const c = cfg || state.config || {};
  const fs = clampVisual(c.ui_font_scale, 0.9, 1.3, 1);
  const lh = clampVisual(c.ui_line_scale, 0.9, 1.2, 1);
  const compact = c.ui_density === 'compact';
  const root = document.documentElement;
  root.style.setProperty('--fs-scale', String(fs));
  root.style.setProperty('--lh-scale', String(lh));
  root.style.setProperty('--density', compact ? '0.92' : '1');
  root.setAttribute('data-density', compact ? 'compact' : 'comfortable');
  const contrast = c.ui_contrast === 'high' ? 'high' : 'normal';
  root.setAttribute('data-contrast', contrast);
  // 镜像到本地，开屏首帧就能用上高对比度，避免先正常再跳变
  try { localStorage.setItem('gm.contrast', contrast); } catch (e) { /* 忽略 */ }
  applyReaderFont();
  syncVisualTimers(c);
  refreshEyeCare();
}
function applyEditorZoom() {
  const groups = (typeof ideGroupsInit === 'function') ? ideGroupsInit() : null;
  const eds = groups
    ? Object.keys(groups).map((k) => groups[k].editor).filter(Boolean)
    : [state.ideEditor].filter(Boolean);
  if (eds.length) {
    const base = Number((state.ideMonacoDefaults || {}).fontSize) || 14;
    const px = Math.max(8, Math.min(40, Math.round(base * editorZoomValue())));
    eds.forEach((ed) => { try { ed.updateOptions({ fontSize: px }); } catch (e) { /* 编辑器未就绪 */ } });
  }
  updateZoomUI();
}
function setChatZoom(z) {
  const v = clampZoom(z);
  if (v === chatZoomValue()) return;
  persistZoom('chat_zoom', v);
  applyChatZoom();
}
function setEditorZoom(z) {
  const v = clampZoom(z);
  if (v === editorZoomValue()) return;
  persistZoom('ide_editor_zoom', v);
  applyEditorZoom();
}
function stepChatZoom(dir) { setChatZoom(chatZoomValue() + dir * ZOOM_STEP); }
function stepEditorZoom(dir) { setEditorZoom(editorZoomValue() + dir * ZOOM_STEP); }
function bindZoom() {
  window.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || e.metaKey) return;
    const t = e.target;
    const inEditor = t && t.closest && t.closest('#ide-editor, #ide-editor-right');
    const inChat = t && t.closest && t.closest('.chat-col');
    if (!inEditor && !inChat) return;
    e.preventDefault();
    const now = Date.now();
    if (now - _zoomWheelAt < 45) return;
    _zoomWheelAt = now;
    const dir = e.deltaY < 0 ? 1 : -1;
    if (inEditor) stepEditorZoom(dir);
    else stepChatZoom(dir);
  }, { passive: false });
  document.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || e.metaKey) return;
    const k = String(e.key || '');
    const plus = k === '=' || k === '+';
    const minus = k === '-' || k === '_';
    const zero = k === '0' || k === ')';
    if (e.altKey && !e.shiftKey) {
      if (plus) { e.preventDefault(); stepEditorZoom(1); }
      else if (minus) { e.preventDefault(); stepEditorZoom(-1); }
      else if (zero) { e.preventDefault(); setEditorZoom(1); }
    } else if (e.shiftKey && !e.altKey) {
      if (plus) { e.preventDefault(); stepChatZoom(1); }
      else if (minus) { e.preventDefault(); stepChatZoom(-1); }
      else if (zero) { e.preventDefault(); setChatZoom(1); }
    }
  }, true);
  bindZoomButtons();
}
/* 缩放的 −/＋/百分比按钮：IDE 状态栏里的那组在面板惰性挂载后才存在，
   所以单独拆出来，挂载后可以再调一次（用 onclick 赋值，重复调用不会叠加）。 */
function bindZoomButtons() {
  document.querySelectorAll('[data-editor-zoom]').forEach((b) => {
    b.onclick = () => stepEditorZoom(Number(b.dataset.editorZoom) || 0);
  });
  document.querySelectorAll('[data-chat-zoom]').forEach((b) => {
    b.onclick = () => stepChatZoom(Number(b.dataset.chatZoom) || 0);
  });
  const ec = document.getElementById('ide-status-zoom-val');
  if (ec) ec.onclick = () => setEditorZoom(1);
  const cc = document.getElementById('chat-zoom-val');
  if (cc) cc.onclick = () => setChatZoom(1);
}
window.gmApplyEditorZoom = applyEditorZoom;
/* IDE 面板在 index.html 里放在 <template id="tpl-ide-panel">，首次进入 IDE 才挂载；
   面板内控件的绑定统一放这里，挂载完成（gm:panel-mounted）后执行一次。 */
let _idePanelBound = false;
function bindIdePanelUI() {
  if (_idePanelBound) return;
  if (!document.querySelector('#ide-panel .ide-body')) return;   // 还没挂载
  _idePanelBound = true;
  // 工具栏按钮统一走命令中心（标题/禁用原因/MRU 与命令面板、快捷键同源）
  const runCmd = (id) => {
    if (window.GMIDE && GMIDE.commands && typeof GMIDE.commands.runAndNotify === 'function') {
      GMIDE.commands.runAndNotify(id);
    }
  };
  $('#ide-refresh').onclick = () => runCmd('刷新目录树');
  ideInitNotice();
  if (typeof ideTreeBindUI === 'function') ideTreeBindUI();
  if (typeof ideSearchBindUI === 'function') ideSearchBindUI();
  if (window.GMIDE && GMIDE.tasks && typeof GMIDE.tasks.bindUi === 'function') {
    GMIDE.tasks.bindUi();
    GMIDE.tasks.onChange = ideUpdateStatus;
  }
  if (typeof ideSyncKeyHints === 'function') ideSyncKeyHints();
  if (typeof ideAiDraftBindUI === 'function') ideAiDraftBindUI();
  $('#ide-newfile').onclick = () => runCmd('新建文件');
  $('#ide-newdir').onclick = () => runCmd('新建文件夹');
  $('#ide-rename').onclick = () => runCmd('重命名当前文件');
  $('#ide-deldir').onclick = () => runCmd('删除当前文件');
  $('#ide-save').onclick = () => runCmd('保存当前文件');
  if ($('#ide-chat-fold')) $('#ide-chat-fold').onclick = () => ideChatToggleFold();
  if ($('#ide-chat-open')) $('#ide-chat-open').onclick = () => ideChatSetFold(false);
  if ($('#ide-diff-btn')) $('#ide-diff-btn').onclick = () => ideShowDiff(state.ideOpen);
  $('#ide-text').addEventListener('input', () => ideSetDirty(state.ideOpen, true));
  // 活动栏（点当前已激活的图标 = 收起文件管理区，见 ideToggleSide）
  $$('#ide-panel .act-btn[data-act]').forEach((b) => {
    b.onclick = () => ideToggleSide(b.dataset.act);
  });
  if ($('#ide-open-vscode')) $('#ide-open-vscode').onclick = () => runCmd('在 VS Code 中打开当前沙箱');
  if ($('#ide-anno-add')) $('#ide-anno-add').onclick = () => ideAnnoAdd();
  if ($('#ide-anno-refresh')) $('#ide-anno-refresh').onclick = () => ideAnnoLoad(state.ideOpen);
  // 命令面板
  if ($('#ide-cmd-input')) {
    $('#ide-cmd-input').addEventListener('input', (e) => { idePaletteRender(e.target.value); });
    $('#ide-cmd-input').addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); idePaletteMove(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); idePaletteMove(-1); }
      else if (e.key === 'Enter') { e.preventDefault(); idePaletteRun(undefined, { side: !!(e.ctrlKey || e.metaKey) }); }
      else if (e.key === 'Escape') { e.preventDefault(); idePaletteClose(); }
    });
    $('#ide-cmd').addEventListener('mousedown', (e) => { if (e.target && e.target.id === 'ide-cmd') idePaletteClose(); });
  }
  if ($('#ide-info-close')) $('#ide-info-close').onclick = () => $('#ide-info').classList.add('hidden');
  // 状态栏的缩放控件也在面板里：挂载后再绑定一次并刷新显示
  bindZoomButtons();
  updateZoomUI();
  setupIdeSideResizer();
  // 审阅面板按钮：DOM 在 template 里，ide-core.js 初次加载时还不存在，挂载后补绑
  if (typeof ideReviewBindUI === 'function') ideReviewBindUI();
}
document.addEventListener('gm:panel-mounted', (e) => {
  if (e.detail && e.detail.id === 'ide-panel') bindIdePanelUI();
});
/* IDE 模式：拖动调整左侧文件管理区宽度（双击恢复默认 245px；松手后记住） */
function setupIdeSideResizer() {
  const rz = $('#ide-side-resizer');
  if (!rz) return;
  const DEFAULT_SIDE_W = 245;
  const clamp = (v) => Math.max(180, Math.min(460, Math.round(v)));
  const apply = (w) => document.documentElement.style.setProperty('--ide-side-w', clamp(w) + 'px');
  // P3：侧栏宽度统一进工作区快照 v1（首次迁移从旧 config 取值）
  let savedW = null;
  if (window.GMIDE && GMIDE.workspace) savedW = Number(GMIDE.workspace.get().sidebar.width);
  if (!(savedW >= 180 && savedW <= 460)) savedW = Number((state.config || {}).ide_side_width);
  if (savedW >= 180 && savedW <= 460) apply(savedW);
  // 宽度按容器 #ide-sides 计（面板本身是 100%，容器还带着 4px 拖拽条）
  const persist = () => {
    const wrap = $('#ide-sides');
    const w = (wrap && wrap.offsetParent) ? clamp(wrap.getBoundingClientRect().width) : DEFAULT_SIDE_W;
    if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.patch({ sidebar: { width: w } });
  };
  rz.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const wrap = $('#ide-sides');
    if (!wrap) return;
    const startX = e.clientX;
    const startW = wrap.getBoundingClientRect().width;
    rz.classList.add('dragging');
    document.body.style.userSelect = 'none';
    const onMove = (ev) => apply(startW + (ev.clientX - startX));
    const onUp = () => {
      rz.classList.remove('dragging');
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      persist();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
  rz.addEventListener('dblclick', () => { apply(DEFAULT_SIDE_W); persist(); });
}
/* ============================================================
   初始化
   ============================================================ */
async function init() {
  bindZoom();
  const res = await fetch('/api/state', { headers: authHeaders() });
  const data = await res.json();
  state.config = data.config;
  // 启动时先把头像动效档位落到 <html>，breathing / off 的首帧就正确（不依赖第一条消息渲染）
  if (typeof avaMotionSync === 'function') avaMotionSync();
  applyChatZoom();
  applyVisualPrefs(state.config);
  state.profile = data.profile;
  applySessionsPayload(data.sessions);
  state.kbs = data.kbs || [];
  state.builtinPresets = data.builtin_presets || {};
  state.builtinPresetLabel = data.builtin_preset_label || '默认（内置）';
  state.searchProviders = data.search_providers || {};
  state.chatSearchAvailable = !!data.chat_search_available;
  state.chatVisionAvailable = !!data.chat_vision_available;
  state.searchEffective = data.search_effective || '';
  state.pendingOpen = data.pending_open || '';
  // 会话运行态：sid -> 'approval' | 'ask'（侧栏显示「待批准 / 待回答」）
  state.pending = data.pending && typeof data.pending === 'object' ? data.pending : {};
  state.contextMenu = data.context_menu || {};
  state.relations = data.relations || [];
  // 知识库脚本按需加载（UX-01）：加载完成后的 bindKbEvents 会补齐关系说明
  if (typeof renderRelationHelp === 'function') renderRelationHelp();
  watchMathNodes();
  // 本地 KaTeX 正常会很快加载；8 秒后仍有待渲染公式，说明库没起来（文件缺失/被拦截）
  setTimeout(() => {
    if (!window.katex && document.querySelector('code.math-pending')) toast('公式库未加载，公式会显示为源码', 'error');
  }, 8000);
  // 上次窗口异常关闭 / 页面刷新时后端可能还有任务在跑：先记进 streamingSids，
  // 侧栏才会显示「生成中」；再自动挂上 attach，任务结束后自动刷新。
  const _running = Array.isArray(data.streaming) ? data.streaming : [];
  state.streamingSids = {};
  _running.forEach((id) => { state.streamingSids[String(id)] = true; });
  // 主题以本地记录优先（<head> 里已经按它画了首帧，这里保持一致，避免闪一下旧配色）；
  // 没有本地记录时再用配置里的值，老配置 light / dark 仍然属于「现代扁平化」。
  let bootTheme = state.config.theme;
  try { bootTheme = localStorage.getItem('gm.theme') || bootTheme; } catch (e) { /* 忽略 */ }
  applyTheme(bootTheme);
  renderSessions();
  if (typeof refreshSessionTrash === 'function') refreshSessionTrash();
  renderMessages();
  if (typeof window.gmTodayInit === 'function') window.gmTodayInit();
  // 上次断线 / 重开窗口时丢失的审批卡、提问卡：按服务端快照补回来
  if (typeof renderPendingCards === 'function') renderPendingCards();
  renderContextBar(data.context);
  // 远端流（刷新后本地没有流对象）也要立刻把「停止」按钮亮起来：
  // 以前只填了 streamingSids，没有同步 UI，结果界面显示「模型输出中」却没有停止键。
  if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
  if (_running.indexOf(String(state.sessions.current)) >= 0) {
    // 自动接回实时输出（attach 回放），而不是只每 5 秒轮询一次进度快照：
    // 后者在首个快照出现前 / 快照间隔里会让界面只剩用户消息与停止键，像「输出消失了」。
    if (typeof resumeLiveOutput === 'function') {
      resumeLiveOutput(state.sessions.current).catch(() => {
        if (typeof keepRecovering === 'function') {
          keepRecovering(state.sessions.current).catch(() => {});
        }
      });
    } else if (typeof keepRecovering === 'function') {
      toast('检测到后台任务仍在运行，完成后会自动刷新');
      keepRecovering(state.sessions.current).catch(() => {});
    }
  }
  // 首屏先渲染完；把已经就绪的库补齐（未就绪的等 onLibReady 回调）
  Object.keys(window.__libs || {}).forEach(onLibReady);
  $('#btn-new').onclick = newSession;
  const handoffBtn = $('#btn-handoff');
  if (handoffBtn) handoffBtn.onclick = handoffSession;
  $('#btn-send').onclick = sendMessage;
  $('#attach-remove').onclick = clearAttach;
  if ($('#search-panel-close')) $('#search-panel-close').onclick = () => closeSearchPanel(true);
  $('#btn-stop').onclick = stopStreaming;
  if ($('#queue-cancel')) $('#queue-cancel').onclick = () => cancelSendQueue();
  if ($('#queue-toggle')) $('#queue-toggle').onclick = () => toggleSendQueue();
  $('#btn-close-ctx').onclick = () => closeCtxDetail();
  $('#btn-close-ctx2').onclick = () => closeCtxDetail();
  $('#ctx-detail-compress').onclick = () => compressContextManually();
  $('#ctx-detail-restore').onclick = () => ctxRestore();
  // 上下文明细：同一个弹窗里的两个页签（占用明细 / token 明细）
  document.querySelectorAll('.ctx-tab').forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll('.ctx-tab').forEach((x) => {
        const on = x === b;
        x.classList.toggle('active', on);
        x.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      const name = b.dataset.ctxTab;
      const up = $('#ctx-pane-usage');
      const ip = $('#ctx-pane-input');
      if (up) up.classList.toggle('hidden', name !== 'usage');
      if (ip) ip.classList.toggle('hidden', name !== 'input');
    };
  });
  // 知识库 / 笔记按需加载（UX-01）：首次点击再拉取分组，加载完成后由 feature-loader 钩子
  // 调用 bindKbEvents / bindNotesEvents，再触发一次原按钮点击。
  bindLazyTool('#btn-kb', 'knowledge', '知识库', 'bindKbEvents', function () {
    return typeof openKbModal === 'function';
  });
  bindLazyTool('#btn-notes', 'notes', '笔记库', 'bindNotesEvents', function () {
    return typeof openNotesModal === 'function';
  });
  // 弹窗无障碍语义：7 个 .modal 共用，一处补齐
  // （原来都没有 role="dialog" / aria-modal，屏幕阅读器不知道这是对话框，也无法把焦点限制进来）
  $$('.modal').forEach((m) => {
    if (!m.hasAttribute('role')) m.setAttribute('role', 'dialog');
    m.setAttribute('aria-modal', 'true');
    if (!m.hasAttribute('aria-label')) {
      const t = m.querySelector('.settings-title, .modal-head-title, .modal-tabs');
      const txt = t ? String(t.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) : '';
      if (txt) m.setAttribute('aria-label', txt);
    }
  });
  // 六个弹窗支持按住标题栏拖动移动
  $$('.modal .modal-card').forEach((card) => {
    const head = card.querySelector('.modal-head');
    if (head) makeDraggable(card, head);
  });
  // 刷新页面：和 Ctrl+R 等价（后端仍在跑的任务会在重载后自动挂回）
  $('#btn-reload').onclick = () => location.reload();
  $('#btn-theme').onclick = () => {
    // 浅色 → 深色 → 跟随系统 → 浅色
    const next = nextThemeMode(currentThemeMode());
    const prev = state.config.theme;
    state.config.theme = next;
    applyTheme(next);
    api('/api/config', Object.assign({}, state.config, { theme: next })).catch(() => { state.config.theme = prev; });
  };
  // 深度思考开关 + 档位（状态存进 config.json，重启保留）
  // 档位在能力浮层内用四档分段按钮直接选，不再弹独立小菜单
  const thinkPill = $('#btn-think');
  const thinkLevels = $('#think-levels');
  const THINK_LABELS = { low: '低', medium: '中', high: '高', max: '最高' };
  state.thinkEnabled = !!state.config.chat_think_enabled;
  state.thinkLevel = state.config.chat_think_level || 'high';
  function syncThinkUI() {
    thinkPill.classList.toggle('active', !!state.thinkEnabled);
    thinkPill.setAttribute('aria-pressed', state.thinkEnabled ? 'true' : 'false');
    const card = thinkPill.closest('.cap-card');
    if (card) card.classList.toggle('on', !!state.thinkEnabled);
    const sub = $('#cap-think-sub');
    if (sub) {
      const label = THINK_LABELS[state.thinkLevel] || '高';
      sub.textContent = state.thinkEnabled ? ('档位 · ' + label) : '未开启';
    }
    if (thinkLevels) thinkLevels.classList.toggle('is-off', !state.thinkEnabled);
    $$('#think-levels .think-opt').forEach((b) => {
      const on = b.dataset.level === state.thinkLevel;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (window.uiCap && typeof window.uiCap.sync === 'function') window.uiCap.sync();
  }
  syncThinkUI();
  // 设置保存 / 历史回滚后，用磁盘配置刷新工具条开关
  window.syncThinkFromConfig = () => {
    state.thinkEnabled = !!state.config.chat_think_enabled;
    state.thinkLevel = state.config.chat_think_level || 'high';
    syncThinkUI();
  };
  thinkPill.onclick = () => {
    state.thinkEnabled = !state.thinkEnabled;
    syncThinkUI();
    api('/api/config', { chat_think_enabled: state.thinkEnabled })
      .then(() => { state.config.chat_think_enabled = state.thinkEnabled; });
    if (window.uiCap && typeof window.uiCap.flash === 'function') {
      window.uiCap.flash(state.thinkEnabled ? '已开启深度思考' : '已关闭深度思考');
    }
  };
  $$('#think-levels .think-opt').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      // 关闭状态下直接点档位 = 以该档位开启深度思考（行高始终常驻，不会导致浮层跳动）
      const wasOn = !!state.thinkEnabled;
      state.thinkLevel = btn.dataset.level;
      if (!wasOn) state.thinkEnabled = true;
      syncThinkUI();
      const patch = { chat_think_level: state.thinkLevel };
      if (!wasOn) patch.chat_think_enabled = true;
      api('/api/config', patch).then(() => {
        state.config.chat_think_level = state.thinkLevel;
        if (!wasOn) state.config.chat_think_enabled = true;
      });
      if (window.uiCap && typeof window.uiCap.flash === 'function') {
        const label = THINK_LABELS[state.thinkLevel] || '高';
        window.uiCap.flash(wasOn ? ('思考档位：' + label) : ('已开启深度思考 · ' + label));
      }
    };
  });
  // 搜索结果侧栏：Esc 关闭（与其它浮层并存时各自处理）
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const p = $('#search-panel');
    if (p && p.classList.contains('open')) closeSearchPanel(true);
  });
  // 联网搜索开关（未配置密钥时不允许点亮）
  state.searchEnabled = !!state.config.search_enabled && hasSearchKey();
  if (state.config.search_enabled && !hasSearchKey()) {
    api('/api/config', { search_enabled: false }).then(() => { state.config.search_enabled = false; });
  }
  syncSearchPill();
  $('#btn-search').onclick = () => {
    if (!state.searchEnabled && !hasSearchKey()) {
      if (window.uiCap && typeof window.uiCap.openSearchConfig === 'function') window.uiCap.openSearchConfig();
      else toast(state.config.search_provider === 'auto'
        ? '自动模式下所有引擎都被关闭了，请在「设置 → 联网与检索」至少勾选一个'
        : '尚未配置搜索服务，请在「设置 → 联网与检索」中填写');
      return;
    }
    state.searchEnabled = !state.searchEnabled;
    syncSearchPill();
    api('/api/config', { search_enabled: state.searchEnabled })
      .then(() => { state.config.search_enabled = state.searchEnabled; });
    if (window.uiCap && typeof window.uiCap.flash === 'function') {
      window.uiCap.flash(state.searchEnabled ? '已开启联网搜索' : '已关闭联网搜索');
    }
  };
  // 用量统计（usage.js 随 settings 分组按需加载；关闭按钮与页签绑定在加载完成后由
  // settings-boot 的 gmBindSettingsRuntime 补齐，这里不再直接引用未加载的函数）
  window.addEventListener('resize', () => {
    if (typeof usageChart === 'undefined') return;
    [usageChart, usageBars, usageCompare, usageShare].forEach((c) => { try { if (c) c.resize(); } catch (e) { /* 忽略 */ } });
  });
  // 双击会话名可重命名
  $('#session-list').addEventListener('dblclick', (e) => {
    if (typeof SESSION_SELECT !== 'undefined' && SESSION_SELECT.active) return;
    const item = e.target.closest('.session-item');
    if (!item) return;
    const idx = Array.from($('#session-list').children).indexOf(item);
    const s = state.sessions.sessions[idx];
    if (s) renameSession(s.id);
  });
  // 输入框
  const input = $('#input');
  input.addEventListener('input', () => {
    autoGrow();
    if (typeof recordSttManualCorrection === 'function') recordSttManualCorrection();
    hideSttChip();
  });
  syncSendBtn();                 // 初始：输入为空时发送键置灰
  input.addEventListener('keydown', (e) => {
    // 中文输入法组词时，Enter 是确认候选字，不能发送
    if (isImeComposing(e)) return;
    // Enter 发送 —— 键位可改（设置 → 快捷键，或按 ? 打开改键清单）
    if (e.shiftKey) return;                        // Shift+Enter 始终是换行，不参与改键
    const hit = hkHit(e, ['composer']);
    if (!hit || hit.id !== 'cmp.sendEnter') return;
    e.preventDefault();
    sendMessage();
  });
  initComposer();                // 输入框增强（composer.js）：补全 / 指令 / 清空 / 快捷键 / AI 优化
  initHotkeys();                 // 快捷键：实时 HUD + 「?」清单（hotkeys.js）
  if (typeof initHall === 'function') initHall();   // 功能大厅（hall.js 已移入按需 hall 分组，加载完成钩子会补调）
  // 大厅外壳已按需加载：首屏这里仍保留入口悬停 / 老用户空闲预取（不依赖 hall.js 已加载）
  (function warmHallGroup() {
    if (typeof window.gmLoadGroup !== 'function') return;
    const warm = () => {
      try { window.gmLoadGroup('hall').catch(() => { /* 预热失败可忽略：进入大厅时会重试并给出失败态 */ }); } catch (e) { /* 忽略 */ }
    };
    document.querySelectorAll('[data-mode="hall"]').forEach((b) => b.addEventListener('pointerenter', warm, { passive: true }));
    let visited = false;
    try { visited = localStorage.getItem('gm.hall.visited') === '1'; } catch (e) { /* 隐私模式 */ }
    if (!visited) return;
    const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 2500));
    const kick = () => idle(() => warm(), { timeout: 4000 });
    if (document.readyState === 'complete') kick();
    else window.addEventListener('load', kick, { once: true });
  })();
  // 语音输入（不传参数就是 Solo 主输入框）
  $('#btn-mic').onclick = () => toggleMic();
  $('#stt-revert').onclick = revertSttChip;
  if ($('#stt-diff-toggle')) $('#stt-diff-toggle').onclick = toggleSttDiff;
  if ($('#stt-retry')) $('#stt-retry').onclick = retrySttPolish;
  if ($('#stt-suggest-accept')) $('#stt-suggest-accept').onclick = acceptSttSuggestion;
  if ($('#stt-suggest-dismiss')) $('#stt-suggest-dismiss').onclick = dismissSttSuggestion;
  // Agent：开关 + 沙箱目录
  $('#btn-agent').onclick = toggleAgent;
  $('#btn-sandbox').onclick = pickSandbox;
  if ($('#btn-sandbox-open')) $('#btn-sandbox-open').onclick = openSandboxFolder;
  $('#btn-sandbox-path').onclick = pickSandboxPath;
  if ($('#btn-sandbox-clear')) $('#btn-sandbox-clear').onclick = clearSandbox;
  // 写入审批档位：手动 / 自动 / 完全访问 / 自定义
  document.querySelectorAll('#agent-menu .approve-opt').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();          // 别让「点外部收起」把点击吃掉
      setApprovalMode(btn.dataset.mode);
    };
  });
  syncAgentUI();
  // IDE / Solo 模式
  const PREFETCH_GROUP = { ide: 'xterm', hall: 'hall', work: 'work' };
  $$('#mode-switch .ms-btn').forEach((b) => {
    b.onclick = () => setUiMode(b.dataset.mode);
    // 模式切换按 tablist 处理：上下键在模式间移动并直接切换
    b.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const list = $$('#mode-switch .ms-btn');
      const i = list.indexOf(b);
      const next = list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length];
      if (!next) return;
      next.focus();
      setUiMode(next.dataset.mode);
    });
    // 悬停 / 聚焦就提前下载该模式的重脚本，点击时少等一次网络往返
    const warm = () => {
      const g = PREFETCH_GROUP[b.dataset.mode];
      if (g && typeof gmPrefetchGroup === 'function') gmPrefetchGroup(g);
    };
    b.addEventListener('mouseenter', warm, { once: true });
    b.addEventListener('focus', warm, { once: true });
  });
  const warmPlugins = () => {
    if (typeof gmPrefetchGroup === 'function') gmPrefetchGroup('plugins');
  };
  const pluginsBtn = $('#btn-plugins');
  if (pluginsBtn) {
    pluginsBtn.addEventListener('mouseenter', warmPlugins, { once: true });
    pluginsBtn.addEventListener('focus', warmPlugins, { once: true });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // 几个弹窗原先都不支持 Esc（只能点 ✕），这里一并接上，键盘用户不必再去够鼠标
    const um = $('#usage-modal');
    if (um && !um.classList.contains('hidden')) { if (typeof closeUsage === 'function') closeUsage(); return; }
    const nm = $('#notes-modal');
    if (nm && !nm.classList.contains('hidden')) { closeNotesModal(); return; }
    const km = $('#kb-modal');
    if (km && !km.classList.contains('hidden')) { closeKbModal(); return; }
  });
  // IDE 面板内的控件在惰性挂载后绑定（见 bindIdePanelUI）
  // IDE 快捷键（仅 IDE 模式生效；键位可在「?」清单里改）
  document.addEventListener('keydown', (e) => {
    if (state.uiMode !== 'ide') return;
    const hit = hkHit(e, ['ide']);
    if (!hit) return;
    // 审阅中心快捷键由 web/ide-review.js 结合「审阅是否打开 / 焦点是否在审阅内」统一处理
    if (hit.id.indexOf('ide.review') === 0) return;
    // 调试键只在焦点不在输入框 / 编辑器文本区时生效（与旧实现一致）
    if (hit.id.indexOf('ide.debug') === 0) {
      const tag = (e.target && e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (document.querySelector('.modal:not(.hidden)')) return;   // 弹窗打开时不启动调试
    }
    // 组焦点快捷键在普通输入框 / 终端里让路；编辑器内（Monaco）仍允许 Ctrl+1..4 切组
    if (/^ide\.group[1-4]$/.test(hit.id) && typeof isTypingTarget === 'function'
        && isTypingTarget(e.target) && !(typeof ideEditorFocused === 'function' && ideEditorFocused())) return;
    e.preventDefault();
    // P3 命令中心：快捷键先查统一命令注册表（与菜单 / 工具栏 / 命令面板同源）
    const _cmdReg = window.GMIDE && GMIDE.commands;
    if (_cmdReg && typeof _cmdReg.runByHk === 'function') {
      const r = _cmdReg.runByHk(hit.id);
      if (r && r.found) {
        if (!r.ran && r.reason && typeof toast === 'function') toast('不可用：' + r.reason);
        return;
      }
    }
    if (hit.id === 'ide.save') saveIdeFile();
    else if (hit.id === 'ide.open') idePaletteOpen('file');
    else if (hit.id === 'ide.palette') idePaletteOpen('cmd');
    else if (hit.id === 'ide.sidebar') ideToggleSidebar();
    else if (hit.id === 'ide.chatFold') ideChatToggleFold();
    else if (hit.id === 'ide.terminal') ideTermToggle();
    else if (hit.id === 'ide.terminalNew') ideTermNew();
    else if (hit.id === 'ide.viewExplorer') ideSwitchSide('explorer');
    else if (hit.id === 'ide.viewSearch') ideSwitchSide('search');
    else if (hit.id === 'ide.viewGit') ideSwitchSide('git');
    else if (hit.id === 'ide.viewDebug') ideSwitchSide('debug');
    else if (hit.id === 'ide.viewTools') ideSwitchSide('tools');
    else if (hit.id === 'ide.panel') { if (window.ideBottom && window.ideBottom.toggle) window.ideBottom.toggle(); }
    else if (hit.id === 'ide.reopen') ideReopenClosed();
    else if (hit.id === 'ide.navBack') ideNavGo(-1);
    else if (hit.id === 'ide.navForward') ideNavGo(1);
    else if (hit.id === 'ide.nextProblem') ideProblemJump(1);
    else if (hit.id === 'ide.prevProblem') ideProblemJump(-1);
    else if (hit.id === 'ide.zen') ideZenToggle();
    else if (hit.id === 'ide.split') ideSplitToggle();
    else if (/^ide\.group[1-4]$/.test(hit.id)) {
      if (typeof ideFocusGroupByIndex === 'function') ideFocusGroupByIndex(Number(hit.id.slice(-1)) - 1);
    } else if (hit.id.indexOf('ide.debug') === 0 && typeof ideDebugShortcut === 'function') ideDebugShortcut(hit.id);
  });
  // 对话内查找（Ctrl+F）；设置面板打开时不接管
  document.addEventListener('keydown', (e) => {
    const m = $('#modal');
    if (m && !m.classList.contains('hidden')) return;
    // 编辑器聚焦时把 Ctrl+F 让给 Monaco —— 那是 VS Code 的「编辑器内查找」。
    // （这条就是需求里说的"冲突时按 VS Code 语义分流"：同一组合键在编辑器里/外含义不同。）
    if (typeof ideEditorFocused === 'function' && ideEditorFocused()) return;
    const hit = hkHit(e, ['global']);
    if (!hit || hit.id !== 'global.find') return;
    e.preventDefault();
    findOpen();
  });
  setupFindBar();
  // Ctrl+Shift+V：切换「渲染 / 源码」。笔记里是预览 ↔ 编辑；Solo 里切最后一条
  // AI 回复（有选区时切选区所在的那条）。IDE 模式让给 Monaco 的 Markdown 预览。
  document.addEventListener('keydown', (e) => {
    const hit = hkHit(e, ['global']);
    if (!hit || hit.id !== 'global.render') return;
    const settings = $('#modal');
    if (settings && !settings.classList.contains('hidden')) return;   // 设置弹窗优先
    const notes = $('#notes-modal');
    if (notes && !notes.classList.contains('hidden')) {
      if (!state.noteCurrent) { toast('先打开一篇笔记'); return; }
      e.preventDefault();
      // 块编辑 ↔ Markdown 源码（预览 / 分栏用顶部的视图切换）
      const next = typeof notesToggleView === 'function' ? notesToggleView() : '';
      toast(next === 'source' ? '已切换到 Markdown 源码' : '已切换到块编辑');
      return;
    }
    if (state.uiMode !== 'solo') return;      // IDE 的 Ctrl+Shift+V 有别的语义
    e.preventDefault();
    toggleChatRenderByKey();
  });
  // 会话搜索：居中浮层（匹配标题与对话正文）
  if (typeof bindSessionSearch === 'function') bindSessionSearch();
  // 会话记录：按目录分组 / 平铺切换
  if (typeof bindSessionGroupToggle === 'function') bindSessionGroupToggle();
  // 会话记录：多选批量操作
  if (typeof bindSessionSelect === 'function') bindSessionSelect();
  // 上次关在剧场时，若当前会话不是剧场会话，就落到大厅，避免会话列表空白
  const embedCfg = window.__GM_EMBED__ || {};
  let startMode = (state.config && state.config.ui_mode) || 'solo';
  // 嵌入模式用 URL 指定工作区（?mode=ide|hall|work），优先于上次配置
  if (embedCfg.mode) startMode = embedCfg.mode;
  // GAL 剧场已下线：历史配置里若是 gal，统一落到大厅
  if (startMode === 'gal') startMode = 'hall';
  // IDE 重脚本按需加载：初始就在 IDE 时先拉 ide 组再切模式；若期间用户已手动切模式则让位
  if (startMode === 'ide' && typeof ensureIdeGroup === 'function') {
    const seq = (typeof _uiModeSeq === 'number') ? ++_uiModeSeq : 0;
    await ensureIdeGroup();
    if (!seq || seq === _uiModeSeq) applyUiMode(startMode);
  } else {
    applyUiMode(startMode);
  }
  // ?hall=<id>：嵌入时直接展开某个大厅模块（模块脚本按需加载，等加载完再打开）
  if (embedCfg.hall && typeof hallOpenFeature === 'function') {
    const openEmbedHall = () => {
      try { hallOpenFeature(embedCfg.hall); } catch (e) { /* 模块 id 不存在就留在大厅首页 */ }
    };
    if (typeof window.gmLoadGroup === 'function') {
      window.gmLoadGroup('hall').then(openEmbedHall).catch((e) => {
        if (typeof toast === 'function') {
          toast('大厅模块加载失败：' + ((e && e.message) || e), 'error', {
            action: {
              label: '重试',
              run: () => {
                window.gmLoadGroup('hall').then(openEmbedHall).catch((e2) => {
                  if (typeof toast === 'function') toast('大厅模块仍加载失败：' + ((e2 && e2.message) || e2), 'error');
                });
              },
            },
          });
        }
      });
    } else {
      openEmbedHall();
    }
  }
  // ?settings=<tab>：嵌入时直接落到某个设置页签
  if (embedCfg.settings) {
    try { window.gmOpenSettings({ tab: embedCfg.settings }); } catch (e) { /* 非法页签忽略 */ }
  }
  // 右键菜单冷启动：这时 SSE 还没连上，服务端把请求放在 /api/state 里兜底
  if (state.pendingOpen && typeof openPathInApp === 'function') {
    const p = state.pendingOpen;
    setTimeout(() => openPathInApp(p), 0);
  }
  // 设置页「系统维护」的右键菜单按钮：按已注册状态给初始文案
  const cmBtn = $('#app-context-menu');
  if (cmBtn) {
    const on = !!(state.contextMenu && state.contextMenu.installed);
    cmBtn.dataset.installed = on ? '1' : '0';
    cmBtn.textContent = on ? '移除右键菜单' : '注册右键菜单';
  }
  // 图片
  // 附件：一个按钮 + 下拉菜单（上传图片 / 上传文档）
  const attachMenu = $('#attach-menu');
  const hideAttachMenu = () => { if (attachMenu) attachMenu.classList.add('hidden'); };
  if ($('#btn-attach')) {
    $('#btn-attach').onclick = (e) => {
      e.stopPropagation();
      if (attachMenu) attachMenu.classList.toggle('hidden');
    };
  }
  if (attachMenu) {
    attachMenu.onclick = (e) => {
      const b = e.target.closest('[data-attach]');
      if (!b) return;
      hideAttachMenu();
      if (b.dataset.attach === 'image') $('#file-input').click();
      else $('#doc-input').click();
    };
  }
  document.addEventListener('click', hideAttachMenu);
  $('#file-input').onchange = (e) => {
    if (e.target.files && e.target.files[0]) attachImageBlob(e.target.files[0]);
    e.target.value = '';
  };
  $('#doc-input').onchange = (e) => {
    // 支持一次选多个：全部追加到待发送附件（不再互相覆盖）
    for (const f of (e.target.files || [])) attachDocBlob(f);
    e.target.value = '';
  };
  // 粘贴：图片走图片通道，其余文件走文档通道（读剪贴板里的文件需 Chrome 91+ / Edge 等 Chromium 桌面版）
  document.addEventListener('paste', (e) => {
    const dt = e.clipboardData || {};
    const picked = [];
    for (const it of (dt.items || [])) {
      if (it.kind === 'file') { const f = it.getAsFile(); if (f) picked.push(f); }
    }
    if (!picked.length && dt.files) for (const f of dt.files) picked.push(f);
    if (!picked.length) return;                 // 剪贴板里没有文件 → 保留文本粘贴的默认行为
    e.preventDefault();
    // 一次粘贴多个文件时全部附上；文档也支持多个，追加而不是覆盖
    for (const f of picked) {
      if (f.type && f.type.startsWith('image/')) attachImageBlob(f);
      else attachDocBlob(f);
    }
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
    if (!files.length) return;
    for (const f of files) {
      if (f.type && f.type.startsWith('image/')) attachImageBlob(f);   // 图片 → 图片通道
      else attachDocBlob(f);                                          // 其余文件 → 文档通道
    }
  });
  // 自主推送：定时提醒
  if ($('#remind-add')) $('#remind-add').onclick = addReminder;
  if ($('#reminders-enabled') && typeof bindReminderSwitches === 'function') bindReminderSwitches();
  startEvents();          // 常驻通道：服务端可在没人提问时主动推送
  // 从后台 / 休眠切回前台：SSE 可能已断，待办状态先对一次账
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && typeof syncPendingState === 'function') syncPendingState();
  });
  // IDE 模式：拖动分隔条调整右侧聊天栏宽度（双击恢复默认；松手后记住）
  (function setupIdeResizer() {
    const rz = $('#ide-resizer');
    if (!rz) return;
    const DEFAULT_W = 340;
    const clamp = (v) => Math.max(300, Math.min(820, Math.round(v)));
    // 按实际栏宽给排版降级：narrow ≤440 收紧内边距，tiny ≤340 让出头像
    const tune = (w) => {
      const col = $('.chat-col');
      if (!col) return;
      col.dataset.cw = w <= 340 ? 'tiny' : (w <= 440 ? 'narrow' : '');
    };
    const apply = (w) => {
      document.documentElement.style.setProperty('--ide-chat-w', w + 'px');
      try { localStorage.setItem('gm.ideChatW', String(w)); } catch (e) { /* 隐私模式 */ }
      tune(w);
    };
    let saved = Number((state.config || {}).ide_chat_width);
    const localW = Number(localStorage.getItem('gm.ideChatW'));
    // 2026-11 编辑器优先：旧默认 518 按浏览器配置一次性迁到 340。
    // 不用写服务端配置 —— 运行中的旧窗口可能把内存里的 518 再写回去；
    // localStorage 既参与首帧（index.html 内联脚本），也能记住这次迁移。
    let migrated = false;
    try { migrated = localStorage.getItem('gm.ide.w340') === '1'; } catch (e) { migrated = false; }
    if (!migrated && saved === 518) {
      saved = 340;
      try { localStorage.setItem('gm.ide.w340', '1'); } catch (e) { /* 忽略 */ }
    }
    if (!(saved >= 300 && saved <= 820) && localW >= 300 && localW <= 820) saved = localW;
    if (saved >= 300 && saved <= 820) apply(saved);
    // 窗口缩放 / 媒体查询（≤1200px 会把栏强制缩到 320）也会改变实际宽度，
    // 只靠拖动时的 apply() 会让 data-cw 停在旧值。盯住真实宽度最稳。
    const col0 = $('.chat-col');
    if (col0 && typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => {
        const w = Math.round(col0.getBoundingClientRect().width);
        if (w > 0) tune(w);
      });
      ro.observe(col0);
    }
    const persist = () => {
      const col = $('.chat-col');
      const w = col ? clamp(col.getBoundingClientRect().width) : DEFAULT_W;
      const cfg = Object.assign({}, state.config || {}, { ide_chat_width: w });
      api('/api/config', cfg).then(() => { state.config = cfg; }).catch(() => {});
    };
    rz.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const col = $('.chat-col');
      if (!col) return;
      const startX = e.clientX;
      const startW = col.getBoundingClientRect().width;
      rz.classList.add('dragging');
      document.body.style.userSelect = 'none';
      // 拖动时给一个宽度气泡：只拖不看数字很难停到想要的宽度
      let tip = null;
      const showTip = (ev, w) => {
        if (!tip) {
          tip = document.createElement('div');
          tip.className = 'ide-resizer-tip';
          document.body.appendChild(tip);
        }
        tip.textContent = w + 'px';
        tip.style.left = ev.clientX + 'px';
        tip.style.top = (ev.clientY + 20) + 'px';
      };
      const onMove = (ev) => {
        const w = clamp(startW - (ev.clientX - startX));
        apply(w);
        showTip(ev, w);
      };
      const onUp = () => {
        rz.classList.remove('dragging');
        document.body.style.userSelect = '';
        if (tip) { tip.remove(); tip = null; }
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        persist();
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
    rz.addEventListener('dblclick', () => { apply(DEFAULT_W); persist(); });
  })();
  // IDE 模式：拖动调整左侧文件管理区宽度（见 setupIdeSideResizer，随面板挂载时绑定）
  // 代码块：复制 / 超长折叠展开
  const onCodeBlockClick = (e) => {
    const foldBtn = e.target.closest('[data-fold]');
    if (foldBtn) {
      const block = foldBtn.closest('.code-block');
      const folded = block.classList.toggle('folded');
      foldBtn.textContent = folded ? ('展开全部（' + foldBtn.dataset.total + ' 行）') : '收起代码';
      return;
    }
    const btn = e.target.closest('[data-copy]');
    if (!btn) return;
    const block = btn.closest('.code-block');
    const code = block ? block.querySelector('code') : null;
    // 就地反馈：按钮文字短暂变「已复制」，不再把提示丢到屏幕底部
    const done = () => {
      const keep = btn.textContent;
      btn.textContent = '已复制';
      btn.classList.add('done');
      clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(() => {
        btn.textContent = keep;
        btn.classList.remove('done');
      }, 1200);
    };
    copyText(code ? code.textContent : '').then((ok) => {
      if (ok) done();
      else toast('复制失败，请手动选择代码', 'error');
    });
  };
  $('#chat').addEventListener('click', onCodeBlockClick);
  // 设置弹窗左侧导航切换
  $$('#modal .settings-nav .snav-btn').forEach((tab) => {
    tab.onclick = () => {
      setSettingsTab(tab.dataset.tab);
      // 窄屏切页后左侧导航收起：焦点交给可见的「返回」，避免掉到 body
      const modal = $('#modal');
      if (modal && modal.classList.contains('mobile-page')) {
        const back = $('#settings-back');
        if (back && back.offsetParent !== null) back.focus();
      }
    };
  });
  // 自动跟随（贴底 / 回到底部按钮 / 用户上翻暂停）统一由 web/follow.js 绑定：
  // 尺寸突变与用户滚动在那里分开判定，避免「内容一跳就断跟随」。
  bindChatFollow();
  // 输入区高度会变（上下文进度条显隐 / 附件条 / 提示换行 / 文本域长高），
  // 按钮的 bottom 必须跟着走，否则会压到输入框上
  positionToBottomBtn();
  if (window.ResizeObserver) new ResizeObserver(positionToBottomBtn).observe(document.querySelector('.composer'));
  window.addEventListener('resize', positionToBottomBtn);
  // 触屏消息操作：点消息区空白或按 Esc 收起已展开的「更多」按钮组。
  const chatEl = $('#chat');
  if (chatEl) {
    chatEl.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.msg-actions')) return;
      if (typeof closeMsgActionMenus === 'function') closeMsgActionMenus(null);
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (typeof closeMsgActionMenus === 'function') closeMsgActionMenus(null);
  });
  // 输入框 / 侧栏 可收起（状态记住，写进 config）
  function applyComposerCollapsed(on, animate) {
    const c = document.querySelector('.composer');
    const body = c && c.querySelector('.composer-body');
    if (body && animate) {
      body.classList.add('animating');
      clearTimeout(c._collapseTimer);
      c._collapseTimer = setTimeout(() => body.classList.remove('animating'), 240);
    }
    if (c) c.classList.toggle('collapsed', !!on);
    // 收起时把输入区移出 Tab 序：否则看不见的 textarea 仍能被键盘聚焦。
    // 只设 inert，不设 aria-hidden，避免焦点还在内部时触发浏览器警告。
    if (body) {
      if (on && body.contains(document.activeElement)) {
        const handle = $('#composer-handle');
        if (handle) handle.focus();
      }
      body.inert = !!on;
    }
    const h = $('#composer-handle');
    if (h) {
      const label = on ? '展开输入框' : '收起输入框';
      h.dataset.tip = label;                 // CSS 气泡文案
      h.setAttribute('aria-label', label);
      h.setAttribute('aria-expanded', on ? 'false' : 'true');
    }
  }
  function applySidebarCollapsed(on) {
    const app = $('#app');
    if (app) app.classList.toggle('side-collapsed', !!on);
    // 与 <head> 内联脚本的首帧状态保持同步；展开时移除，避免 CSS 继续压成 0 宽
    document.documentElement.toggleAttribute('data-side-collapsed', !!on);
    // 顶栏会话开关：所有模式共用，收起后仍然可见
    const top = $('#btn-sidebar-top');
    if (top) {
      const label = on ? '展开会话列表' : '收起会话列表';
      top.title = label;
      top.setAttribute('aria-label', label);
      top.setAttribute('aria-controls', 'sidebar');
      top.setAttribute('aria-expanded', on ? 'false' : 'true');
      top.classList.toggle('is-on', !on);
    }
    syncModeSwitchHome();
  }
  applyComposerCollapsed(!!(state.config && state.config.composer_collapsed));
  /* ---------------- 会话侧栏：按模式记忆 ---------------- */
  // Solo 以会话列表为主要工作区，默认展开；IDE / 大厅 / 工作台 / 插件默认收起。
  // 每个模式单独记忆手动开合，互不影响；Solo 仍同步服务端偏好，其余只存本地。
  const SIDEBAR_DEFAULT_COLLAPSED = {
    solo: false, ide: true, hall: true, work: true, plugins: true,
  };
  const SIDEBAR_MODE_KEY = 'gm.sidebarByMode.v1';
  function sidebarIsNarrow() {
    try { return window.matchMedia('(max-width: 900px)').matches; } catch (e) { return false; }
  }
  function sidebarModeMap() {
    try {
      const raw = localStorage.getItem(SIDEBAR_MODE_KEY);
      const obj = raw ? JSON.parse(raw) : null;
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch (e) { return {}; }
  }
  function sidebarSaveMode(mode, collapsed) {
    try {
      const map = sidebarModeMap();
      map[mode] = collapsed ? 1 : 0;
      localStorage.setItem(SIDEBAR_MODE_KEY, JSON.stringify(map));
    } catch (e) { /* 隐私模式：只影响本次会话 */ }
  }
  function sidebarCollapsedFor(mode) {
    const m = mode || 'solo';
    if (sidebarIsNarrow()) {
      try {
        const sm = localStorage.getItem('gm.sideMobile');
        return sm === null ? true : sm === '1';
      } catch (e) { return true; }
    }
    const map = sidebarModeMap();
    if (Object.prototype.hasOwnProperty.call(map, m)) return !!map[m];
    // 首次迁移：Solo 沿用旧的全局偏好，其余模式按默认策略
    if (m === 'solo' && state.config && typeof state.config.sidebar_collapsed === 'boolean') {
      return !!state.config.sidebar_collapsed;
    }
    return SIDEBAR_DEFAULT_COLLAPSED[m] !== false;
  }
  function applySidebarForMode(mode) {
    const m = mode || state.uiMode || 'solo';
    // 手机 / 平板切模式时把抽屉收起来，避免挡在内容上
    const target = sidebarIsNarrow() ? true : sidebarCollapsedFor(m);
    const app = $('#app');
    if (!app || app.classList.contains('side-collapsed') === target) return;
    app.classList.add('no-side-anim');       // 切模式不做宽度动画，避免 IDE 连续 resize
    applySidebarCollapsed(target);
    requestAnimationFrame(() => requestAnimationFrame(() => app.classList.remove('no-side-anim')));
  }
  window.gmSidebarSync = (mode) => {
    try { applySidebarForMode(mode); } catch (e) { /* 侧栏同步失败不影响切模式 */ }
  };
  applySidebarCollapsed(sidebarCollapsedFor(state.uiMode || 'solo'));
  // 窄屏：进入抽屉态时自动收起；点遮罩 / 主区任意位置关闭，避免侧栏盖住对话
  (function bindNarrowSidebar() {
    const mq = window.matchMedia ? window.matchMedia('(max-width: 900px)') : null;
    const collapse = () => {
      applySidebarCollapsed(true);
      try { localStorage.setItem('gm.sideMobile', '1'); } catch (e) { /* 忽略 */ }
    };
    if (mq) {
      const onChange = (e) => { if (e.matches) collapse(); };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }
    document.addEventListener('pointerdown', (e) => {
      if (!sidebarIsNarrow()) return;
      const app = $('#app');
      if (!app || app.classList.contains('side-collapsed')) return;
      const t = e.target;
      if (t && t.closest && (t.closest('#sidebar') || t.closest('#btn-sidebar-top'))) return;
      collapse();
    }, true);
  })();
  if ($('#composer-handle')) $('#composer-handle').onclick = () => {
    const c = document.querySelector('.composer');
    const on = !(c && c.classList.contains('collapsed'));
    applyComposerCollapsed(on, true);
    state.config = Object.assign({}, state.config || {}, { composer_collapsed: on });
    api('/api/config', { composer_collapsed: on }).catch(() => {});
  };
  function toggleSidebar(force) {
    const on = (typeof force === 'boolean') ? force : !$('#app').classList.contains('side-collapsed');
    // IDE 模式下侧栏宽度过渡会带着 Monaco 一起变宽：过渡期间冻结自动布局，
    // 否则每一帧都全量 layout，动画看起来就是「卡一下」（见 base.css 的说明）。
    if (state.uiMode === 'ide' && typeof ideFreezeEditorLayout === 'function') ideFreezeEditorLayout(240);
    applySidebarCollapsed(on);
    if (sidebarIsNarrow()) {
      try { localStorage.setItem('gm.sideMobile', on ? '1' : '0'); } catch (e) { /* 隐私模式 */ }
    } else {
      const mode = state.uiMode || 'solo';
      sidebarSaveMode(mode, on);
      // Solo 继续同步服务端偏好（跨设备）；其他模式只存本地，避免互相覆盖
      if (mode === 'solo') {
        state.config = Object.assign({}, state.config || {}, { sidebar_collapsed: on });
        api('/api/config', { sidebar_collapsed: on }).catch(() => {});
      }
    }
  }
  if ($('#btn-sidebar-top')) $('#btn-sidebar-top').onclick = () => toggleSidebar();
  bindChips();
  if (!String(state.config.chat_api_key || '').trim()) {
    setTimeout(() => { window.gmOpenSettings({ tab: 'chat' }); toast('首次使用：请先填写聊天 API 密钥'); }, 400);
  }
  input.focus({ preventScroll: true });
}
// 标题栏按钮不等 /api/state：窗口一显示就能点（否则启动后前几秒点最大化没反应）
if (document.querySelector('#tb-max')) bindTitlebar();
else document.addEventListener('DOMContentLoaded', bindTitlebar, { once: true });
document.addEventListener('DOMContentLoaded', init);
/* ============================================================
   模式切换：固定放在左侧导航栏
   ------------------------------------------------------------
   旧壳层曾在侧栏收起时把 #mode-switch 挪到悬浮容器；新壳层把模式切换
   固定在 #app-rail，侧栏开合都不再搬动它，这里只做一次兜底校正。
   ============================================================ */
function syncModeSwitchHome() {
  const ms = document.getElementById('mode-switch');
  const rail = document.getElementById('app-rail');
  if (!ms || !rail) return;
  if (!rail.contains(ms)) rail.insertBefore(ms, rail.children[1] || null);
}
/* Ctrl+Alt+1..4 直接切模式：不依赖侧栏，也不依赖当前模式 */
document.addEventListener('keydown', (e) => {
  if (!e.ctrlKey || !e.altKey || e.shiftKey || e.metaKey) return;
  const mode = { '1': 'solo', '2': 'ide', '3': 'hall', '4': 'work' }[e.key];
  if (!mode || typeof setUiMode !== 'function') return;
  e.preventDefault();
  setUiMode(mode);
});
/* UX-01：审阅中心（review 分组）在后台空闲时预取，Solo 里 AI 改文件的审阅 / 撤销无缝可用；
   不阻塞首屏，也不影响首屏脚本预算。 */
(function prefetchReviewGroup() {
  const go = function () {
    if (typeof ensureReviewGroup === 'function') ensureReviewGroup();
  };
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(go, { timeout: 2500 });
  else setTimeout(go, 1500);
})();
