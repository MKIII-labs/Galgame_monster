'use strict';
/* ============================================================
   模式切换外壳（UX-01 首屏减重）
   ------------------------------------------------------------
   IDE / 审阅 / 笔记 / 知识库 / 设置等重模块已移入按需分组；
   这里只保留「切换工作区」所需的轻量外壳：
   ensureIdeGroup / ensurePanelMounted / applyUiMode / setUiMode。
   ide-core.js 本体随 ide 分组加载，进入 IDE 前由 ensureIdeGroup 先拉取；
   Solo 里的 AI 改动审阅由 review 分组（ide-kernel + 审阅中心）提前在后台加载。
   ============================================================ */
let ideGroupReady = false;
let ideGroupErr = null;
let _uiModeSeq = 0;
function ensureIdeGroup() {
  if (ideGroupReady || typeof window.gmLoadGroup !== 'function') return Promise.resolve();
  if (!ensureIdeGroup._p) {
    ensureIdeGroup._p = window.gmLoadGroup('ide')
      .then(() => { ideGroupReady = true; ideGroupErr = null; ensureIdeGroup._p = null; })
      .catch((e) => { ideGroupErr = e; ensureIdeGroup._p = null; console.warn('[IDE] 脚本加载失败', e); });
  }
  return ensureIdeGroup._p;
}
/* Solo 审阅中心（review 分组）按需加载：首屏不解析，空闲 / 发送前预取。
   进入 IDE 时 ide 分组依赖 review，会复用同一个 Promise。 */
function ensureReviewGroup() {
  if (typeof window.gmLoadGroup !== 'function') return Promise.resolve();
  if (!ensureReviewGroup._p) {
    ensureReviewGroup._p = window.gmLoadGroup('review')
      .catch((e) => { console.warn('[审阅] 脚本加载失败', e); })
      .then(() => { ensureReviewGroup._p = null; });
  }
  return ensureReviewGroup._p;
}
/* ---------------- 工作区加载失败态（UX-08） ----------------
   脚本组加载失败不能留白：给出原因 + 重试 / 复制诊断 / 运行观测。
   工作台模板（#tpl-work-panel）就在 #work-panel 里，不能整块 innerHTML 覆盖，
   所以失败卡片挂在独立的子容器里，成功后移除。 */
function ensureModeErrorHost(panel, id) {
  let host = document.getElementById(id);
  if (!host && panel) {
    host = document.createElement('div');
    host.id = id;
    host.className = 'gm-mode-error';
    panel.appendChild(host);
  }
  return host;
}
function showIdeLoadError() {
  const ed = $('#ide-editor');
  if (!ed || typeof window.gmErrorPanel !== 'function') return;
  window.gmErrorPanel(ed, {
    label: 'IDE 工作区', key: 'ide', error: ideGroupErr,
    onRetry: async () => {
      ideGroupErr = null;
      await ensureIdeGroup();
      if (!ideGroupReady) { showIdeLoadError(); return; }
      if (typeof window.gmAsyncClearError === 'function') window.gmAsyncClearError('ide');
      applyUiMode('ide');
    },
  });
}
function showWorkLoadError(err) {
  const panel = $('#work-panel');
  if (!panel || typeof window.gmErrorPanel !== 'function') return;
  const host = ensureModeErrorHost(panel, 'gm-work-load-error');
  if (!host) return;
  window.gmErrorPanel(host, {
    label: '工作台', key: 'work', error: err,
    onRetry: () => {
      if (typeof window.gmAsyncClearError === 'function') window.gmAsyncClearError('work');
      return window.gmLoadGroup('work').then(() => {
        if (state.uiMode !== 'work') return;
        ensurePanelMounted('work-panel');
        if (typeof workEnterMode === 'function') workEnterMode();
      }).catch((e2) => { showWorkLoadError(e2); });
    },
  });
}
function showHallLoadError(err) {
  const panel = $('#hall-panel');
  if (!panel || typeof window.gmErrorPanel !== 'function') return;
  const host = document.getElementById('gm-hall-load-error') || ensureModeErrorHost(panel, 'gm-hall-load-error');
  if (!host) return;
  window.gmErrorPanel(host, {
    label: '功能大厅', key: 'hall', error: err,
    onRetry: () => {
      if (typeof window.gmAsyncClearError === 'function') window.gmAsyncClearError('hall');
      host.remove();
      window.gmLoadGroup('hall').then(() => {
        if (state.uiMode === 'hall' && typeof hallEnterMode === 'function') hallEnterMode();
      }).catch((e2) => { showHallLoadError(e2); });
    },
  });
}
function showPluginsLoadError(err) {
  const body = $('#plugins-body');
  if (!body || typeof window.gmErrorPanel !== 'function') return;
  window.gmErrorPanel(body, {
    label: '插件市场', key: 'plugins', error: err,
    onRetry: () => {
      if (typeof window.gmAsyncClearError === 'function') window.gmAsyncClearError('plugins');
      return window.gmLoadGroup('plugins').then(() => {
        if (state.uiMode === 'plugins' && typeof marketEnter === 'function') marketEnter();
      }).catch((e2) => { showPluginsLoadError(e2); });
    },
  });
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
  // 惰性挂载出来的按钮也带 data-hk：补一次平台键位提示（UX-18）
  if (typeof hkSyncHintsAll === 'function') { try { hkSyncHintsAll(); } catch (e) { /* 忽略 */ } }
  return true;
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
  if (m === 'ide' && typeof ideChatRestoreFold === 'function') ideChatRestoreFold();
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
    if (!ideGroupReady && ideGroupErr) {
      showIdeLoadError();
    } else {
    const startIde = () => {
      if (typeof ideInitOnce === 'function') ideInitOnce();
      if (typeof ideAutoCollapseOnEnter === 'function') ideAutoCollapseOnEnter();
      if (typeof loadIdeTree === 'function') loadIdeTree();
      if (typeof ideWatchStart === 'function') ideWatchStart();
    };
    // xterm 内核按需加载：必须在 Monaco 的 AMD loader 之前执行，
    // 否则 xterm / addon-fit 的 UMD 会被当成 AMD 模块注册，拿不到 window.Terminal。
    if (typeof window.Terminal !== 'function' && typeof window.gmLoadGroup === 'function') {
      window.gmLoadGroup('xterm').then(startIde).catch((e) => {
        console.warn('[终端] xterm 加载失败', e);
        if (typeof toast === 'function') {
          toast('终端内核加载失败：' + ((e && e.message) || e), 'error', {
            action: {
              label: '重试',
              run: () => window.gmLoadGroup('xterm')
                .then(() => { if (typeof toast === 'function') toast('终端内核已就绪', 'ok'); })
                .catch((e2) => { if (typeof toast === 'function') toast('终端内核仍加载失败：' + ((e2 && e2.message) || e2), 'error'); }),
            },
          });
        }
        startIde();
      });
    } else {
      startIde();
    }
    }
  } else if (typeof ideWatchStop === 'function') {
    ideWatchStop();
  }
  if (m === 'hall') {
    const enterHall = () => {
      if (typeof hallEnterMode === 'function') hallEnterMode();
    };
    if (typeof hallEnterMode === 'function') enterHall();
    else if (typeof window.gmLoadGroup === 'function') {
      window.gmLoadGroup('hall').then(() => {
        if (state.uiMode !== 'hall') return;
        const errHost = document.getElementById('gm-hall-load-error');
        if (errHost) errHost.remove();
        enterHall();
      }).catch((e) => {
        console.warn('[大厅] 脚本加载失败', e);
        showHallLoadError(e);
      });
    }
  } else if (typeof hallLeaveMode === 'function') {
    hallLeaveMode();                   // 离开大厅：把挂在 <body> 上的浮层（大图）收掉
  }
  if (m === 'work') {
    // core.js 是本组第一个脚本，先于 templates.js 等执行；必须等整组加载完再 enter，
    // 否则 workBind 里引用后续文件的函数会抛 ReferenceError，视图切换全部失效。
    const enterWork = () => {
      if (typeof window.gmAsyncClearError === 'function') window.gmAsyncClearError('work');
      const failHost = document.getElementById('gm-work-load-error');
      if (failHost) failHost.remove();
      if (state.uiMode === 'work' && typeof workEnterMode === 'function') workEnterMode();
    };
    if (typeof window.gmLoadGroup === 'function') {
      window.gmLoadGroup('work').then(enterWork).catch((e) => {
        console.warn('[工作台] 脚本加载失败', e);
        showWorkLoadError(e);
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
        if (typeof window.gmAsyncClearError === 'function') window.gmAsyncClearError('plugins');
        if (state.uiMode === 'plugins' && typeof marketEnter === 'function') marketEnter();
      }).catch((e) => { console.warn('[插件] 脚本加载失败', e); showPluginsLoadError(e); });
    }
  }
  // 会话列表按模式过滤：进/出剧场时立刻换一份列表
  if (typeof renderSessions === 'function' && state.sessions && state.sessions.sessions) renderSessions();
  // 模式切换会显示 / 隐藏输入区：同步「回到底部」与 Toast 的避让高度
  if (typeof positionToBottomBtn === 'function') positionToBottomBtn();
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
window.ensureIdeGroup = ensureIdeGroup;
window.ensureReviewGroup = ensureReviewGroup;
window.setUiMode = setUiMode;
window.applyUiMode = applyUiMode;
