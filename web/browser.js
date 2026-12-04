/* 内置浏览器外壳（仅在 Electron 壳里生效）。
   ------------------------------------------------------------
   原生页面在 Electron 主进程的 WebContentsView 里，不在 DOM 中；
   这个面板负责工具栏、标签条，并把内容区矩形回传给主进程。
   没有 window.gmBrowser（普通浏览器打开）时整块不出现。 */
'use strict';

(function () {
  const api = window.gmBrowser;
  if (!api) return;

  const $ = (sel, root) => (root || document).querySelector(sel);
  const KEY = 'gm.browserOpen';
  let state = { visible: false, active: '', tabs: [] };
  let raf = 0;

  const shell = document.createElement('aside');
  shell.id = 'gm-browser';
  shell.className = 'hidden';
  shell.setAttribute('aria-label', '内置浏览器');
  shell.innerHTML = [
    '<div class="gmbr-head">',
    '<div class="gmbr-nav">',
    '<button type="button" data-nav="back" title="后退">‹</button>',
    '<button type="button" data-nav="forward" title="前进">›</button>',
    '<button type="button" id="gmbr-reload" data-nav="reload" title="刷新">⟳</button>',
    '</div>',
    '<form class="gmbr-form"><input id="gmbr-url" type="text" spellcheck="false"',
    ' autocomplete="off" placeholder="输入网址，回车打开"></form>',
    '<select id="gmbr-vp" title="视口">',
    '<option value="fit">自适应</option>',
    '<option value="1440x900">1440×900</option>',
    '<option value="1280x800">1280×800</option>',
    '<option value="390x844">390×844 手机</option>',
    '</select>',
    '<button type="button" id="gmbr-new" title="新建标签页">＋</button>',
    '<button type="button" id="gmbr-close" title="关闭内置浏览器">✕</button>',
    '</div>',
    '<div id="gmbr-tabs" class="gmbr-tabs hidden"></div>',
    '<div id="gmbr-view" class="gmbr-view">',
    '<div class="gmbr-empty">在地址栏输入网址，或让 AI 用 computer_open 打开页面</div>',
    '</div>',
  ].join('');
  document.body.appendChild(shell);

  const view = $('#gmbr-view', shell);
  const input = $('#gmbr-url', shell);
  const tabsBar = $('#gmbr-tabs', shell);
  const reloadBtn = $('#gmbr-reload', shell);

  function normalize(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
    if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(s)) return 'http://' + s;
    if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#]|$)/.test(s)) return 'http://' + s;
    return 'https://' + s;
  }

  function hostOf(url) {
    try { return new URL(url).host; } catch (e) { return ''; }
  }

  // 原生视图永远盖在网页上层：设置 / 命令面板 / 阅读器这类全屏浮层打开时先收起，
  // 关掉后再按矩形放回来（这里只管可见性，页面本身不销毁）。
  const BLOCKING = ['#modal', '#palette', '#session-search-modal', '#work-modal',
    '#review-modal', '.rd-root'];

  function blockedByOverlay() {
    for (const sel of BLOCKING) {
      for (const el of document.querySelectorAll(sel)) {
        if (el.getClientRects().length) return true;
      }
    }
    return false;
  }

  function syncBounds() {
    if (shell.classList.contains('hidden') || blockedByOverlay()) {
      api.setPanel({ visible: false });
      return;
    }
    const r = view.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    api.setPanel({
      visible: true,
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(r.width),
      height: Math.round(r.height),
    });
  }

  function queueSync() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; syncBounds(); });
  }

  function renderTabs() {
    const tabs = Array.isArray(state.tabs) ? state.tabs : [];
    tabsBar.textContent = '';
    tabsBar.classList.toggle('hidden', !tabs.length);
    view.classList.toggle('has-tab', tabs.length > 0);
    for (const tab of tabs) {
      const el = document.createElement('div');
      el.className = 'gmbr-tab' + (tab.active ? ' active' : '');
      el.title = tab.url || '';
      const label = document.createElement('span');
      label.textContent = tab.title || hostOf(tab.url) || '新标签页';
      const close = document.createElement('button');
      close.type = 'button';
      close.textContent = '×';
      close.title = '关闭标签页';
      close.addEventListener('click', (e) => {
        e.stopPropagation();
        api.closeTab(tab.id);
      });
      el.addEventListener('click', () => api.selectTab(tab.id));
      el.append(label, close);
      tabsBar.appendChild(el);
    }
  }

  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    state = next;
    const tabs = Array.isArray(next.tabs) ? next.tabs : [];
    const active = tabs.find((t) => t.active) || {};
    if (document.activeElement !== input) {
      input.value = active.url && active.url !== 'about:blank' ? active.url : '';
    }
    if (reloadBtn) reloadBtn.dataset.nav = active.loading ? 'stop' : 'reload';
    renderTabs();
    const open = !shell.classList.contains('hidden');
    if (next.visible && !open) openPanel(false);
    else queueSync();
  }

  function openPanel(fromUser) {
    shell.classList.remove('hidden');
    if (fromUser) {
      try { localStorage.setItem(KEY, '1'); } catch (e) { /* 隐私模式 */ }
      input.focus();
      input.select();
    }
    queueSync();
  }

  function closePanel(fromUser) {
    shell.classList.add('hidden');
    api.setPanel({ visible: false });
    if (fromUser) {
      try { localStorage.setItem(KEY, '0'); } catch (e) { /* 隐私模式 */ }
    }
  }

  // ---------- 工具栏 ----------
  shell.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => api.nav(btn.dataset.nav));
  });
  $('#gmbr-new', shell).addEventListener('click', () => {
    api.newTab('about:blank');
    input.focus();
  });
  $('#gmbr-close', shell).addEventListener('click', () => closePanel(true));
  $('.gmbr-form', shell).addEventListener('submit', (e) => {
    e.preventDefault();
    const url = normalize(input.value);
    if (!url) return;
    api.navigate(url);
    input.blur();
  });
  $('#gmbr-vp', shell).addEventListener('change', (e) => {
    const value = e.target.value;
    if (value === 'fit') {
      api.viewport({ reset: true });
      input.focus();
      return;
    }
    const [width, height] = value.split('x').map((n) => parseInt(n, 10));
    api.viewport({
      width, height, mobile: width < 600, dpr: 1,
    });
    input.focus();
  });

  // ---------- 顶栏入口 ----------
  const right = $('.topbar-right');
  if (right) {
    const btn = document.createElement('button');
    btn.id = 'btn-browser';
    btn.className = 'topbar-icon';
    btn.type = 'button';
    btn.title = '内置浏览器';
    btn.setAttribute('aria-label', '内置浏览器');
    btn.innerHTML = '<svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/>'
      + '<path d="M3 12h18M12 3c2.6 2.7 2.6 15.3 0 18M12 3c-2.6 2.7-2.6 15.3 0 18"/></svg>';
    btn.addEventListener('click', () => {
      if (shell.classList.contains('hidden')) openPanel(true);
      else closePanel(true);
    });
    right.insertBefore(btn, $('#btn-inspector') || null);
  }

  // ---------- 尺寸 / 状态 ----------
  window.addEventListener('resize', queueSync);
  if (window.ResizeObserver) new ResizeObserver(queueSync).observe(view);
  // 缩放（Ctrl±）会让 CSS 像素与窗口 DIP 的比例变化，主进程按当前缩放换算；
  // 这里定期重发一次矩形，保证视图始终贴在内容区上。
  setInterval(() => {
    if (!shell.classList.contains('hidden')) syncBounds();
  }, 1000);

  api.onState(applyState);
  api.onReveal(() => openPanel(false));
  if (localStorage.getItem(KEY) === '1') openPanel(false);
  api.state().then(applyState).catch(() => {});
})();
