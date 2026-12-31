/* ============================================================
   划词问答内核（AskKit）
   ------------------------------------------------------------
   对话旁注 / 笔记 / PDF 三处原来各写一套问答卡片：三种 DOM、三条请求链路、
   三份定位与关闭逻辑，能力也不一致（只有对话流式、只有对话有多轮）。
   这里统一成一张卡片，适配器只声明：
     scope/source/selection  —— 线程分组与上下文（后端据此拼 prompt）
     anchor                  —— 同一段选区复用同一个线程
     persist                 —— 「存为批注」落到 annotations 表
     extras                  —— PDF 的翻译 / 高亮 / 批注等扩展按钮
     onQuote                 —— 「引用到对话」
   内核负责：面板渲染、定位 / 拖动、线程（多轮 + 服务端持久化）、SSE 流式、
   停止、错误态、markdown、复制 / 引用 / 存批注、Esc / 外部点击关闭。
   ============================================================ */
'use strict';
(function () {
  var MAX_HISTORY = 12;      // 与服务端 aside_store.MAX_HISTORY 对齐
  var WIDTH = 420;
  var MIN_WIDTH = 360;
  var MAX_WIDTH = 720;
  var MIN_HEIGHT = 280;
  var MAX_HEIGHT = 760;
  var PREF_KEY = 'gm.askkit.prefs.v1';
  var FS_LEVELS = ['std', 'lg', 'xl'];
  var S = {
    panel: null, opts: null, scope: '', source: 'chat', threads: [], threadId: '',
    history: [],             // [{ q, a }]
    busy: false,
    pinned: false,           // 钉住：点击卡片外部也不关闭
    aborter: null, openSeq: 0, pending: null, drag: null, resize: null,
    prefs: loadPrefs(),      // 面板级字号档位 + 拖拽宽度
    loadedFor: '', ro: null,
    docked: false,           // 停靠模式：固定在右侧陪伴栏里，不浮动、不遮挡正文
    dockRoot: null,
  };
  function $(sel, root) { return (root || S.panel || document).querySelector(sel); }
  function loadPrefs() {
    var out = { fs: 'lg', width: 0, height: 0 };
    var obj = window.prefsGet(PREF_KEY, null);
    if (!obj || typeof obj !== 'object') return out;
    if (FS_LEVELS.indexOf(obj.fs) >= 0) out.fs = obj.fs;
    var w = Number(obj.width);
    if (Number.isFinite(w) && w >= MIN_WIDTH && w <= MAX_WIDTH) out.width = Math.round(w);
    var h = Number(obj.height);
    if (Number.isFinite(h) && h >= MIN_HEIGHT && h <= MAX_HEIGHT) out.height = Math.round(h);
    return out;
  }
  function savePrefs() {
    window.prefsSet(PREF_KEY, { fs: S.prefs.fs, width: S.prefs.width || 0, height: S.prefs.height || 0 });
  }
  function clampWidth(w) {
    var max = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, window.innerWidth - 24));
    return Math.max(MIN_WIDTH, Math.min(max, w));
  }
  function clampHeight(h) {
    var max = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, window.innerHeight - 24));
    return Math.max(MIN_HEIGHT, Math.min(max, h));
  }
  function applyFont() {
    var panel = S.panel;
    if (!panel) return;
    var fs = FS_LEVELS.indexOf(S.prefs.fs) >= 0 ? S.prefs.fs : 'lg';
    panel.setAttribute('data-fs', fs);
    Array.prototype.forEach.call(panel.querySelectorAll('.askkit-fs-opt'), function (b) {
      var on = b.getAttribute('data-fs-opt') === fs;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  function applyWidth() {
    var panel = S.panel;
    if (!panel || S.docked) return;
    if (window.innerWidth <= 900) { panel.style.width = ''; return; }
    panel.style.width = S.prefs.width ? clampWidth(S.prefs.width) + 'px' : '';
  }
  function applyHeight() {
    var panel = S.panel;
    if (!panel || S.docked) return;
    if (window.innerWidth <= 900) {
      panel.style.height = '';
      panel.style.maxHeight = '';
      return;
    }
    if (S.prefs.height) {
      panel.style.height = clampHeight(S.prefs.height) + 'px';
      panel.style.maxHeight = 'none';
    } else {
      panel.style.height = '';
      panel.style.maxHeight = '';
    }
  }
  function applyPrefs() {
    applyFont();
    applyWidth();
    applyHeight();
  }
  var esc = window.escapeHtml;
  function md(text) {
    return (typeof window.safeRenderMarkdown === 'function')
      ? window.safeRenderMarkdown(String(text || ''))
      : esc(text).replace(/\n/g, '<br>');
  }
  function toast(msg, type) {
    if (typeof window.toast === 'function') window.toast(msg, type);
  }
  function copyText(text) { window.copyTextNotice(text, { okType: 'ok', failMode: 'prompt', promptMsg: '复制这段内容：' }); }
  function apiJson(url, body) { return window.apiJson(url, body); }
  /* ---------------- 面板 ---------------- */
  function buildPanel() {
    var panel = document.createElement('div');
    panel.className = 'askkit hidden';
    panel.setAttribute('role', 'dialog');
    panel.innerHTML =
      '<div class="askkit-head"><span class="askkit-title">划词问答</span><div class="askkit-tabs" role="tablist"></div><button type="button" class="askkit-new" title="在当前选区上新建一个问答">＋</button>' +
        '<button type="button" class="askkit-fs" title="字号（标准 / 适中 / 大）" aria-label="调整字号" aria-haspopup="true" aria-expanded="false">Aa</button>' +
        '<button type="button" class="askkit-more hidden" title="更多" aria-label="更多" aria-haspopup="true" aria-expanded="false"><svg class="ic"><use href="#i-more"/></svg></button>' +
        '<button type="button" class="askkit-pin" title="钉住面板（点击外部不关闭）" aria-label="钉住面板" aria-pressed="false"><svg class="ic"><use href="#i-pin"/></svg></button>' +
        '<button type="button" class="askkit-x" title="关闭（Esc）">✕</button></div><div class="askkit-fs-pop hidden" role="menu" aria-label="字号">' +
        '<button type="button" class="askkit-fs-opt" role="menuitemradio" data-fs-opt="std" aria-pressed="false">标准</button>' +
        '<button type="button" class="askkit-fs-opt" role="menuitemradio" data-fs-opt="lg" aria-pressed="false">适中</button>' +
        '<button type="button" class="askkit-fs-opt" role="menuitemradio" data-fs-opt="xl" aria-pressed="false">大</button></div><div class="askkit-more-pop hidden" role="menu" aria-label="更多操作">' +
        '<div class="askkit-tools"></div><button type="button" class="askkit-link askkit-menu-item" data-act="capture" hidden>记入笔记</button>' +
        '<button type="button" class="askkit-link askkit-menu-item" data-act="save" hidden>存为批注</button></div><div class="askkit-quote" title="点击展开 / 收起"></div>' +
      '<div class="askkit-toolout hidden"></div><div class="askkit-thread"></div><div class="askkit-chips"></div><div class="askkit-input-row">' +
        '<textarea class="askkit-input" rows="2" placeholder="就这段内容提问…（Enter 发送，Shift+Enter 换行）"></textarea><button type="button" class="askkit-send">发送</button></div><div class="askkit-foot">' +
        '<button type="button" class="askkit-link" data-act="copy">复制回答</button><button type="button" class="askkit-link" data-act="quote">引用到对话</button>' +
        '<span class="askkit-hint">Enter 发送 · Shift+Enter 换行</span></div><div class="askkit-resize-w" data-rz="w" title="拖动调整宽度" aria-hidden="true"></div>' +
      '<div class="askkit-resize-h" data-rz="h" title="拖动调整高度" aria-hidden="true"></div>' +
      '<div class="askkit-resize" data-rz="both" title="拖动调整宽度和高度" aria-hidden="true"></div>';
    panel.addEventListener('click', onPanelClick);
    panel.addEventListener('click', onToolClick);
    panel.addEventListener('dblclick', function (e) {
      var tab = e.target.closest('.askkit-tab');
      if (tab) renameThread(tab.dataset.tid);
    });
    panel.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    panel.querySelector('.askkit-send').addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      askInput();
    });
    $('.askkit-input', panel).addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        askInput();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (!hideFsPop()) close();
      }
    });
    bindDrag(panel);
    bindTabsScroll(panel);
    bindResize(panel);
    document.body.appendChild(panel);
    return panel;
  }
  function ensurePanel() {
    if (!S.panel) {
      S.panel = buildPanel();
      S.panel.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
      applyPrefs();
      if (typeof window.ResizeObserver === 'function') {
        S.ro = new window.ResizeObserver(function () {
          if (S.drag || S.resize) return;      // 用户正在拖动 / 调宽时不要抢位置
          clampIntoView();
        });
        S.ro.observe(S.panel);
      }
    }
    return S.panel;
  }
  function onPanelClick(e) {
    if (!e.target.closest('.askkit-fs-pop') && !e.target.closest('.askkit-fs')) hideFsPop();
    if (e.target.closest('.askkit-fs')) return toggleFsPop();
    if (!e.target.closest('.askkit-more-pop') && !e.target.closest('.askkit-more')) hideMorePop();
    if (e.target.closest('.askkit-more')) return toggleMorePop();
    var fsOpt = e.target.closest('.askkit-fs-opt');
    if (fsOpt) return setFs(fsOpt.getAttribute('data-fs-opt'));
    var closeX = e.target.closest('.askkit-tab-x');
    if (closeX) { e.stopPropagation(); return closeTab(closeX.dataset.close); }
    var tab = e.target.closest('.askkit-tab');
    if (tab) return switchThread(tab.dataset.tid);
    if (e.target.closest('.askkit-new')) return newThread();
    if (e.target.closest('.askkit-pin')) return setPinned(!S.pinned);
    if (e.target.closest('.askkit-x')) return close();
    var act = e.target.closest('[data-act]');
    if (act) {
      var id = act.dataset.act;
      if (id === 'copy') return copyAnswer();
      if (id === 'quote') return quoteToChat();
      if (id === 'capture') { var r = act.getBoundingClientRect(); hideMorePop(); return captureToNote(r); }
      if (id === 'save') { hideMorePop(); return saveAsAnno(); }
    }
    var chip = e.target.closest('.askkit-chip');
    if (chip && !S.busy) {
      var input = $('.askkit-input');
      if (input) input.value = chip.dataset.q || '';
      askInput();
      return;
    }
    var quote = e.target.closest('.askkit-quote');
    if (quote) quote.classList.toggle('open');
  }
  /* 停靠 / 脱离：停靠时面板挂进宿主容器（右侧陪伴栏）并铺满，不再 fixed 浮动 */
  function setDock(dockRoot) {
    var panel = S.panel;
    if (!panel) return;
    S.docked = !!dockRoot;
    S.dockRoot = dockRoot || null;
    var host = dockRoot || document.body;
    if (panel.parentNode !== host) host.appendChild(panel);
    panel.classList.toggle('askkit-docked', S.docked);
    if (S.docked) {
      panel.style.left = '';
      panel.style.top = '';
      panel.style.width = '';
      panel.style.height = '';
      panel.style.maxHeight = '';
      setPinned(false);
    }
  }
  function place() {
    var panel = S.panel;
    if (!panel || panel.classList.contains('hidden') || !S.opts || S.docked) return;
    var rect = S.opts.rect || { left: 80, top: 120, bottom: 140 };
    var w = panel.offsetWidth || WIDTH;
    var h = panel.offsetHeight || 320;
    var left = Math.max(12, Math.min(window.innerWidth - w - 12, rect.left));
    var top = (rect.bottom || 140) + 10;
    if (top + h > window.innerHeight - 12) top = Math.max(12, (rect.top || 120) - h - 10);
    if (top + h > window.innerHeight - 12) top = Math.max(12, window.innerHeight - h - 12);
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
  }
  /* 面板高度不是常量：回答在流式增长、切换线程、补历史、扩展工具输出都会变高。
     只在「打开」时定位一次的话，一旦长过窗口下沿，面板最底部的输入框就会落到
     窗口之外——看得见卡片却点不进去、也打不出字。
     所以尺寸一变就把面板夹回视口内：只夹边界、不重新锚定到选区，避免回答
     增长时面板来回跳。 */
  function clampIntoView() {
    var panel = S.panel;
    if (!panel || panel.classList.contains('hidden') || S.docked) return;
    var w = panel.offsetWidth || WIDTH;
    var h = panel.offsetHeight || 320;
    var r = panel.getBoundingClientRect();
    var left = Math.max(12, Math.min(window.innerWidth - w - 12, r.left));
    var top = Math.max(12, Math.min(window.innerHeight - h - 12, r.top));
    if (Math.abs(left - r.left) > 0.5) panel.style.left = left + 'px';
    if (Math.abs(top - r.top) > 0.5) panel.style.top = top + 'px';
  }
  function bindDrag(panel) {
    var head = $('.askkit-head', panel);
    head.addEventListener('pointerdown', function (e) {
      // 标签栏（含标签间隙）不参与卡片拖动：横向拖动 / 滑动用来滚标签
      if (S.docked || e.target.closest('button, .askkit-tabs')) return;
      var r = panel.getBoundingClientRect();
      S.drag = { x: e.clientX - r.left, y: e.clientY - r.top };
      head.setPointerCapture(e.pointerId);
    });
    head.addEventListener('pointermove', function (e) {
      if (!S.drag) return;
      var left = Math.max(6, Math.min(window.innerWidth - panel.offsetWidth - 6, e.clientX - S.drag.x));
      var top = Math.max(6, Math.min(window.innerHeight - panel.offsetHeight - 6, e.clientY - S.drag.y));
      panel.style.left = left + 'px';
      panel.style.top = top + 'px';
    });
    var end = function () { S.drag = null; };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
  }
  function toggleFsPop(force) {
    var pop = $('.askkit-fs-pop');
    var btn = $('.askkit-fs');
    if (!pop || !btn) return;
    var show = typeof force === 'boolean' ? force : pop.classList.contains('hidden');
    if (show) hideMorePop();
    pop.classList.toggle('hidden', !show);
    btn.setAttribute('aria-expanded', show ? 'true' : 'false');
  }
  /* 返回 true 表示当时浮层开着、本次已经关闭（Esc 优先关浮层） */
  function hideFsPop() {
    var pop = $('.askkit-fs-pop');
    if (!pop || pop.classList.contains('hidden')) return false;
    toggleFsPop(false);
    return true;
  }
  function toggleMorePop(force) {
    var pop = $('.askkit-more-pop');
    var btn = $('.askkit-more');
    if (!pop || !btn) return;
    var show = typeof force === 'boolean' ? force : pop.classList.contains('hidden');
    if (show) hideFsPop();
    pop.classList.toggle('hidden', !show);
    btn.setAttribute('aria-expanded', show ? 'true' : 'false');
  }
  function hideMorePop() {
    var pop = $('.askkit-more-pop');
    if (!pop || pop.classList.contains('hidden')) return false;
    toggleMorePop(false);
    return true;
  }
  function syncMore() {
    var btn = $('.askkit-more');
    if (!btn) return;
    var extras = (S.opts && S.opts.extras) || [];
    var cap = $('[data-act="capture"]');
    var save = $('[data-act="save"]');
    var show = extras.length > 0 || !!(cap && !cap.hidden) || !!(save && !save.hidden);
    btn.classList.toggle('hidden', !show);
    if (!show) hideMorePop();
  }
  function setFs(level) {
    if (FS_LEVELS.indexOf(level) < 0) return;
    S.prefs.fs = level;
    applyFont();
    savePrefs();
    hideFsPop();
    if (S.panel && !S.panel.classList.contains('hidden')) clampIntoView();
  }
  /* 标签栏横向滚动：滚轮横滚 + 鼠标按住拖动 + 触屏原生横滑；边缘渐隐 + 当前标签自动可见 */
  function syncTabsFade(box) {
    if (!box) return;
    var max = box.scrollWidth - box.clientWidth;
    box.classList.toggle('more-left', max > 1 && box.scrollLeft > 1);
    box.classList.toggle('more-right', max > 1 && box.scrollLeft < max - 1);
  }
  function keepActiveTabVisible(box) {
    if (!box) return;
    var tab = box.querySelector('.askkit-tab.active');
    if (tab) {
      var br = box.getBoundingClientRect();
      var tr = tab.getBoundingClientRect();
      var pad = 8;
      if (tr.left < br.left + pad) box.scrollLeft -= br.left + pad - tr.left;
      else if (tr.right > br.right - pad) box.scrollLeft += tr.right - br.right + pad;
    }
    syncTabsFade(box);
  }
  function bindTabsScroll(panel) {
    var box = $('.askkit-tabs', panel);
    if (!box) return;
    var drag = null;
    var noClick = false;
    box.addEventListener('scroll', function () { syncTabsFade(box); }, { passive: true });
    // 鼠标滚轮：纵向滚轮转成横向滚动（触控板横向 deltaX 也兼容）
    box.addEventListener('wheel', function (e) {
      if (box.scrollWidth <= box.clientWidth + 1) return;
      var raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!raw) return;
      var unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? box.clientWidth : 1);
      var dx = raw * unit;
      var max = box.scrollWidth - box.clientWidth;
      var before = box.scrollLeft;
      if ((dx < 0 && before <= 0) || (dx > 0 && before >= max - 0.5)) return;
      box.scrollLeft = Math.max(0, Math.min(max, before + dx));
      if (box.scrollLeft !== before) e.preventDefault();
    }, { passive: false });
    // 鼠标按住拖动（触屏交给 touch-action: pan-x 原生横滑）
    box.addEventListener('pointerdown', function (e) {
      noClick = false;
      if (e.pointerType === 'touch') return;
      if (e.button != null && e.button !== 0) return;
      if (box.scrollWidth <= box.clientWidth + 1) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: box.scrollLeft, moved: false };
    });
    box.addEventListener('pointermove', function (e) {
      if (!drag || drag.id !== e.pointerId) return;
      var dx = e.clientX - drag.x;
      var dy = e.clientY - drag.y;
      if (!drag.moved) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        if (Math.abs(dy) > Math.abs(dx)) { drag = null; return; }
        drag.moved = true;
        box.classList.add('dragging');
        try { box.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      }
      e.preventDefault();
      box.scrollLeft = drag.left - dx;
    });
    var endDrag = function (e) {
      if (!drag || (e && e.pointerId != null && e.pointerId !== drag.id)) return;
      var moved = drag.moved;
      drag = null;
      box.classList.remove('dragging');
      if (moved) {
        // 拖动松手不触发标签切换 / 删除
        noClick = true;
        setTimeout(function () { noClick = false; }, 0);
      }
    };
    box.addEventListener('pointerup', endDrag);
    box.addEventListener('pointercancel', endDrag);
    box.addEventListener('click', function (e) {
      if (!noClick) return;
      noClick = false;
      e.preventDefault();
      e.stopPropagation();
    }, true);
  }
  function bindResize(panel) {
    var handles = panel.querySelectorAll('[data-rz]');
    Array.prototype.forEach.call(handles, function (handle) {
      handle.addEventListener('pointerdown', function (e) {
        if (S.docked) return;
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        if (window.innerWidth <= 900) return;
        e.preventDefault();
        e.stopPropagation();
        var r = panel.getBoundingClientRect();
        S.resize = {
          mode: handle.getAttribute('data-rz') || 'both', x: e.clientX, y: e.clientY,
          w: r.width, h: r.height, left: r.left, top: r.top,
        };
        try { handle.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      });
      handle.addEventListener('pointermove', function (e) {
        if (!S.resize) return;
        var st = S.resize;
        if (st.mode === 'w' || st.mode === 'both') {
          var w = clampWidth(st.w + (e.clientX - st.x));
          panel.style.width = w + 'px';
          var left = st.left;
          if (left + w > window.innerWidth - 6) left = Math.max(6, window.innerWidth - w - 6);
          panel.style.left = left + 'px';
        }
        if (st.mode === 'h' || st.mode === 'both') {
          var h = clampHeight(st.h + (e.clientY - st.y));
          panel.style.height = h + 'px';
          panel.style.maxHeight = 'none';
          var top = st.top;
          if (top + h > window.innerHeight - 6) top = Math.max(6, window.innerHeight - h - 6);
          panel.style.top = top + 'px';
        }
      });
      var end = function (e) {
        if (!S.resize) return;
        var st = S.resize;
        S.resize = null;
        var r = panel.getBoundingClientRect();
        if (st.mode === 'w' || st.mode === 'both') {
          var w = Math.round(r.width);
          if (w >= MIN_WIDTH && w <= MAX_WIDTH) S.prefs.width = w;
        }
        if (st.mode === 'h' || st.mode === 'both') {
          var h = Math.round(r.height);
          if (h >= MIN_HEIGHT && h <= MAX_HEIGHT) S.prefs.height = h;
        }
        savePrefs();
        if (e && e.pointerId != null) {
          try { handle.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
        }
        clampIntoView();
      };
      handle.addEventListener('pointerup', end);
      handle.addEventListener('pointercancel', end);
    });
  }
  function renderHeader() {
    var opts = S.opts || {};
    $('.askkit-title').textContent = opts.title || '划词问答';
    var quote = $('.askkit-quote');
    quote.textContent = opts.quote || '';
    quote.setAttribute('data-ref', opts.label || '');
    quote.classList.remove('open');
    renderTabs();
    renderTools();
    renderChips();
    var save = $('[data-act="save"]');
    if (save) save.hidden = !opts.persist;
    var cap = $('[data-act="capture"]');
    if (cap) cap.hidden = !opts.onCapture;
    var quoteBtn = $('[data-act="quote"]');
    if (quoteBtn) quoteBtn.hidden = !opts.onQuote;
    hideMorePop();
    syncMore();
  }
  function renderTabs() {
    var box = $('.askkit-tabs');
    if (!box) return;
    box.innerHTML = '';
    // 服务端按创建顺序返回（旧 → 新）；标签页按「左新右旧」展示，最新的排最左。
    S.threads.slice().reverse().forEach(function (t) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'askkit-tab' + (t.id === S.threadId ? ' active' : '');
      b.dataset.tid = t.id;
      b.title = '双击改名';
      var label = document.createElement('span');
      label.className = 'askkit-tab-t';
      label.textContent = t.title || '问答';
      b.appendChild(label);
      var x = document.createElement('span');
      x.className = 'askkit-tab-x';
      x.dataset.close = t.id;
      x.textContent = '✕';
      x.title = '删除这个问答';
      b.appendChild(x);
      box.appendChild(b);
    });
    keepActiveTabVisible(box);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () { keepActiveTabVisible(box); });
    }
  }
  function renderTools() {
    var box = $('.askkit-tools');
    var extras = (S.opts && S.opts.extras) || [];
    box.innerHTML = '';
    if (!extras.length) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    extras.forEach(function (ex) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'askkit-tool';
      b.dataset.extra = ex.id;
      b.textContent = ex.label || ex.id;
      box.appendChild(b);
    });
  }
  function renderChips() {
    var box = $('.askkit-chips');
    var quick = (S.opts && S.opts.quick) || [];
    box.innerHTML = '';
    if (!quick.length || S.history.length) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    quick.forEach(function (item) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'askkit-chip';
      b.dataset.q = item[1];
      b.textContent = item[0];
      box.appendChild(b);
    });
  }
  function renderHistory() {
    var box = $('.askkit-thread');
    box.innerHTML = '';
    S.history.forEach(function (turn) {
      appendTurn(turn.q, turn.a, false);
    });
    box.scrollTop = box.scrollHeight;
    renderChips();
  }
  function appendTurn(q, a, streaming) {
    var box = $('.askkit-thread');
    var wrap = document.createElement('div');
    wrap.className = 'askkit-turn';
    var qEl = document.createElement('div');
    qEl.className = 'askkit-q';
    qEl.textContent = q;
    var aEl = document.createElement('div');
    aEl.className = 'askkit-a';
    if (streaming) aEl.textContent = a || '';
    else aEl.innerHTML = md(a || '');
    wrap.appendChild(qEl);
    wrap.appendChild(aEl);
    box.appendChild(wrap);
    box.scrollTop = box.scrollHeight;
    return aEl;
  }
  function showTool(html) {
    var out = $('.askkit-toolout');
    if (!out) return;
    out.classList.remove('hidden');
    if (typeof html === 'string') out.innerHTML = html;
    else { out.innerHTML = ''; out.appendChild(html); }
    out.scrollTop = 0;
  }
  function hideTool() {
    var out = $('.askkit-toolout');
    if (!out) return;
    out.classList.add('hidden');
    out.innerHTML = '';
  }
  function setBusy(on) {
    S.busy = !!on;
    var send = $('.askkit-send');
    var input = $('.askkit-input');
    if (send) { send.textContent = on ? '停止' : '发送'; send.classList.toggle('busy', on); }
    if (input) input.disabled = on;
    var chips = S.panel ? S.panel.querySelectorAll('.askkit-chip') : [];
    Array.prototype.forEach.call(chips, function (b) { b.disabled = on; });
  }
  /* ---------------- 线程 ---------------- */
  function threadsOp(body) {
    return apiJson('/api/ask/threads', body).catch(function () { return null; });
  }
  function threadPayload(op) {
    var opts = S.opts || {};
    return {
      op: op, scope: S.scope, source: S.source, thread_id: S.threadId, selection: opts.selection || {},
      include_message: !!opts.includeMessage, message_text: opts.messageText || '', anchor: opts.anchor || '',
      doc_key: opts.docKey || '', title: String(opts.quote || '').replace(/\s+/g, ' ').slice(0, 40),
    };
  }
  function sameAnchor(t) {
    var opts = S.opts || {};
    return String(t.anchor || '') === String(opts.anchor || '') && String(t.source || '') === String(S.source || '')
      && String((t.selection || {}).text || '') === String((opts.selection || {}).text || '');
  }
  function ensureThreads() {
    var key = S.scope + '|' + S.source;
    if (S.loadedFor === key) return Promise.resolve();
    S.loadedFor = key;
    return threadsOp({ op: 'list', scope: S.scope, source: S.source }).then(function (j) {
      S.threads = (j && j.threads) || [];
      renderTabs();
    });
  }
  function ensureThread() {
    if (S.pending) return S.pending;
    var seq = S.openSeq;
    var want = String((S.opts && S.opts.threadId) || '');
    S.pending = ensureThreads().then(function () {
      // 从检查器「旁注」列表点进来时按 id 精确打开，不靠锚点猜
      var hit = want
        ? S.threads.find(function (x) { return x.id === want; })
        : S.threads.find(sameAnchor);
      if (hit) return hit;
      return threadsOp(threadPayload('create')).then(function (j) {
        if (!j || !j.thread) return null;
        S.threads.push(j.thread);
        return j.thread;
      });
    }).then(function (t) {
      if (t && seq === S.openSeq && !S.threadId) {
        S.threadId = t.id;
        renderTabs();
      }
      return t;
    }).finally(function () { S.pending = null; });
    return S.pending;
  }
  function applyThread(t) {
    if (!t) return;
    S.threadId = t.id;
    S.history = (t.history || []).map(function (h) { return { q: h.q, a: h.a }; }).slice(-MAX_HISTORY);
    renderTabs();
    renderHistory();
    var save = $('[data-act="save"]');
    if (save) save.disabled = !lastAnswer();
  }
  function switchThread(tid) {
    if (!tid || tid === S.threadId || S.busy) return;
    var t = S.threads.find(function (x) { return x.id === tid; });
    if (t) applyThread(t);
  }
  function newThread() {
    if (S.busy) return toast('等这条回答结束再新建');
    threadsOp(threadPayload('create')).then(function (j) {
      if (!j || !j.thread) return toast('新建失败', 'error');
      S.threads.push(j.thread);
      applyThread(j.thread);
      var input = $('.askkit-input');
      if (input) { input.value = ''; input.focus(); }
    });
  }
  async function renameThread(tid) {
    var t = S.threads.find(function (x) { return x.id === tid; });
    if (!t) return;
    var name = await appPrompt('问答名称（留空保留原名）', t.title || '');
    if (name == null) return;
    threadsOp({ op: 'rename', scope: S.scope, thread_id: tid, title: name }).then(function (j) {
      if (!j || !j.thread) return toast('改名失败', 'error');
      t.title = j.thread.title;
      renderTabs();
    });
  }
  function closeTab(tid) {
    if (S.busy && tid === S.threadId) return toast('等这条回答结束再关闭');
    threadsOp({ op: 'delete', scope: S.scope, thread_id: tid }).then(function (j) {
      if (!j || !j.ok) return toast('删除失败', 'error');
      S.threads = S.threads.filter(function (x) { return x.id !== tid; });
      if (S.threadId !== tid) return renderTabs();
      S.threadId = '';
      S.history = [];
      var next = S.threads[S.threads.length - 1];
      if (next) return applyThread(next);
      close();
    });
  }
  /* ---------------- 提问 ---------------- */
  function askInput() {
    if (S.busy) return stop();
    var input = $('.askkit-input');
    var q = String((input && input.value) || '').trim();
    if (!q) { if (input) input.focus(); return; }
    if (input) input.value = '';
    ask(q);
  }
  function ask(question) {
    if (!S.opts || S.busy) return;
    var opts = S.opts;
    var seq = S.openSeq;
    var aEl = appendTurn(question, '…', true);
    setBusy(true);
    renderChips();
    var answer = '';
    var ctrl = new AbortController();
    S.aborter = ctrl;
    var payload = {
      scope: S.scope, source: S.source, thread_id: S.threadId,
      session_id: (typeof state !== 'undefined' && state.sessions && state.sessions.current) || '',
      selection: opts.selection || {}, include_message: !!opts.includeMessage, message_text: opts.messageText || '',
      question: question, history: S.history.slice(-MAX_HISTORY),
    };
    var failed = '';
    fetch('/api/ask/stream', {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload),
      signal: ctrl.signal,
    }).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (j) {
          throw new Error((j && j.error) || ('HTTP ' + res.status));
        });
      }
      return readSSE(res, function (obj) {
        if (obj.type === 'delta') {
          answer += obj.text || '';
          aEl.textContent = answer;
          aEl.parentElement.parentElement.scrollTop = aEl.parentElement.parentElement.scrollHeight;
        } else if (obj.type === 'error') {
          failed = obj.message || '问答失败';
        } else if (obj.type === 'reasoning' && !answer) {
          // 思考阶段的正文还没到：给一个比「…」更明确的占位
          aEl.textContent = '思考中…';
        }
      });
    }).then(function () {
      if (seq !== S.openSeq) return;
      if (failed) throw new Error(failed);
      if (answer) {
        aEl.innerHTML = md(answer);
        S.history.push({ q: question, a: answer });
        if (S.history.length > MAX_HISTORY) S.history.shift();
        renderChips();
      } else {
        aEl.textContent = '（没有返回内容）';
      }
    }).catch(function (e) {
      if (seq !== S.openSeq) return;
      if (e && e.name === 'AbortError') {
        if (answer) {
          aEl.innerHTML = md(answer) + '<div class="askkit-stopped">（已停止）</div>';
          S.history.push({ q: question, a: answer });
        } else {
          aEl.textContent = '（已停止）';
        }
        return;
      }
      aEl.textContent = '问答失败：' + ((e && e.message) || e);
      aEl.classList.add('err');
    }).finally(function () {
      if (seq !== S.openSeq) return;
      S.aborter = null;
      setBusy(false);
      var input = $('.askkit-input');
      if (input && !S.panel.classList.contains('hidden')) input.focus();
      var save = $('[data-act="save"]');
      if (save) save.disabled = !lastAnswer();
    });
  }
  function stop() {
    if (S.aborter) {
      try { S.aborter.abort(); } catch (e) { /* 已结束 */ }
    }
  }
  function lastAnswer() {
    var last = S.history[S.history.length - 1];
    return (last && last.a) || '';
  }
  /* 钉住：点击卡片外部不再关闭（Esc / ✕ 仍可关），方便一边看旁注一边翻笔记、知识库 */
  function setPinned(on) {
    S.pinned = !!on;
    var btn = $('.askkit-pin');
    if (!btn) return;
    btn.classList.toggle('on', S.pinned);
    btn.setAttribute('aria-pressed', S.pinned ? 'true' : 'false');
    btn.title = S.pinned ? '已钉住（点击外部不关闭）' : '钉住面板（点击外部不关闭）';
  }
  /* 记入笔记：把「原文 + 全部问答」交给适配器，由它决定落到哪个笔记 */
  function captureToNote(anchorRect) {
    if (!S.history.length) return toast('先提问再记入笔记');
    if (!S.opts || typeof S.opts.onCapture !== 'function') return;
    var btn = $('[data-act="capture"]');
    var rect = anchorRect || (btn ? btn.getBoundingClientRect() : null);
    try {
      Promise.resolve(S.opts.onCapture({
        quote: (S.opts && S.opts.quote) || '', history: S.history.slice(),
      }, rect)).catch(function (e) {
        toast('记入笔记失败：' + ((e && e.message) || e), 'error');
      });
    } catch (e) {
      toast('记入笔记失败：' + ((e && e.message) || e), 'error');
    }
  }
  function copyAnswer() {
    var text = lastAnswer();
    if (!text) return toast('还没有可复制的回答');
    copyText(text);
  }
  function quoteToChat() {
    var last = S.history[S.history.length - 1];
    if (!last || !last.a) return toast('先提问再引用');
    var text = '问：' + (last.q || '') + '\n\n答：' + last.a;
    if (typeof S.opts.onQuote === 'function') S.opts.onQuote(text, last);
    else if (typeof window.addQuote === 'function') window.addQuote(text, S.opts.label || '');
    else return toast('当前界面不支持引用', 'error');
    toast('已引用到对话');
  }
  function saveAsAnno() {
    var last = S.history[S.history.length - 1];
    if (!last || !last.a) return toast('先提问再保存');
    if (!S.opts || typeof S.opts.persist !== 'function') return;
    var btn = $('[data-act="save"]');
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    Promise.resolve(S.opts.persist({ question: last.q, answer: last.a })).then(function (ok) {
        if (ok === false) return;
        toast('已存为批注', 'ok');
      }).catch(function (e) { toast('保存失败：' + ((e && e.message) || e), 'error'); })
      .finally(function () {
        if (btn) { btn.disabled = false; btn.textContent = '存为批注'; }
      });
  }
  /* ---------------- 扩展按钮（PDF 翻译 / 高亮 / 批注） ---------------- */
  function runExtra(id) {
    var extras = (S.opts && S.opts.extras) || [];
    var ex = extras.find(function (x) { return x.id === id; });
    if (!ex) return;
    var kit = {
      showTool: showTool, hideTool: hideTool, toast: toast, close: close, quote: (S.opts && S.opts.quote) || '',
      selection: (S.opts && S.opts.selection) || {}, ask: function (q) { ask(q); },
    };
    try {
      Promise.resolve(ex.run(kit)).catch(function (e) {
        showTool('<div class="askkit-tool-err">' + esc((e && e.message) || e) + '</div>');
      });
    } catch (e) {
      showTool('<div class="askkit-tool-err">' + esc((e && e.message) || e) + '</div>');
    }
  }
  // 扩展按钮点击（事件委托，避免每次重渲染重复绑定）
  function onToolClick(e) {
    var btn = e.target.closest('[data-extra]');
    if (!btn) return;
    hideMorePop();
    runExtra(btn.dataset.extra);
  }
  /* ---------------- 打开 / 关闭 ---------------- */
  function open(opts) {
    opts = opts || {};
    // 从别的入口重新打开（例如阅读器 → 对话）：先让上一个宿主清理自己的停靠态
    if (S.panel && !S.panel.classList.contains('hidden') && S.opts
        && typeof S.opts.onClose === 'function' && S.opts.onClose !== opts.onClose) {
      try { S.opts.onClose(); } catch (e) { /* 忽略 */ }
    }
    if (S.busy) stop();
    S.openSeq += 1;
    S.opts = opts;
    S.scope = String(opts.scope || ('session:' + ((typeof state !== 'undefined'
      && state.sessions && state.sessions.current) || '_')));
    S.source = String(opts.source || 'chat');
    S.threads = [];
    S.threadId = '';
    S.history = [];
    S.loadedFor = '';
    S.pending = null;
    var panel = ensurePanel();
    setDock(opts.dockRoot || null);
    applyPrefs();
    hideFsPop();
    hideMorePop();
    panel.classList.remove('hidden');
    setPinned(false);
    panel.querySelector('.askkit-thread').innerHTML = '';
    hideTool();
    renderHeader();
    var input = $('.askkit-input');
    if (input) { input.value = ''; input.disabled = false; }
    setBusy(false);
    place();
    requestAnimationFrame(place);
    var save = $('[data-act="save"]');
    if (save) save.disabled = true;
    setTimeout(function () { if (input) input.focus(); }, 0);
    var seq = S.openSeq;
    ensureThread().then(function (t) {
      if (!t || seq !== S.openSeq) return;
      applyThread(t);
      place();
    });
    // UX-09：接入统一浮层管理器（Esc 栈顶 / 焦点归还；停靠陪读栏不锁焦点）
    if (window.gmOverlay) {
      if (S.ov && !S.ov.isClosed()) { S.ov.onClose = null; S.ov.close('reopen'); }
      S.ov = window.gmOverlay.open({
        id: 'askkit', root: panel, panel: panel, initial: 'none',
        trap: !S.docked, inert: false, esc: true,
        onEsc: function () {
          var hadPop = hideFsPop();
          if (hideMorePop()) hadPop = true;
          return !!hadPop;
        },
        onClose: function () { closeUi(); },
      });
    }
    return {
      close: close, runExtra: runExtra, focus: function () { if (input) input.focus(); },
    };
  }
  function close() {
    if (S.ov && !S.ov.isClosed()) { S.ov.close('api'); return; }
    S.ov = null;
    closeUi();
  }
  function closeUi() {
    S.ov = null;
    var prev = S.opts;
    var wasOpen = !!(S.panel && !S.panel.classList.contains('hidden'));
    stop();
    S.openSeq += 1;
    S.busy = false;
    S.opts = null;
    S.threads = [];
    S.threadId = '';
    S.history = [];
    S.loadedFor = '';
    S.resize = null;
    if (S.panel) {
      hideFsPop();
      hideMorePop();
      S.panel.classList.add('hidden');
      hideTool();
    }
    if (wasOpen && prev && typeof prev.onClose === 'function') {
      try { prev.onClose(); } catch (e) { /* 忽略 */ }
    }
  }
  /* 宿主布局变化（全屏切换 / 停靠栏出现或消失）时把已打开的面板移到新宿主 */
  function redock(dockRoot) {
    if (!S.panel || S.panel.classList.contains('hidden')) return false;
    if (S.opts) S.opts.dockRoot = dockRoot || null;
    setDock(dockRoot || null);
    applyPrefs();
    if (!S.docked) place();
    return true;
  }
  // 点击卡片外部关闭（回答进行中不关，避免误触丢结果）
  document.addEventListener('pointerdown', function (e) {
    if (!S.panel || S.panel.classList.contains('hidden')) return;
    if (S.panel.contains(e.target)) return;
    hideFsPop();
    hideMorePop();
    if (e.target.closest && (e.target.closest('.selbar') || e.target.closest('.selbar-more-menu'))) return;
    // 「记入笔记」浮层挂在 body 上，点它也不能把旁注关掉
    if (e.target.closest && e.target.closest('#nt-cap-pop')) return;
    // 浮层开着时，外部点击只关浮层（交互更接近「选择目标」而不是「放弃」）
    if (document.getElementById('nt-cap-pop')) return;
    // 停靠面板是陪读栏：点正文 / 滚页面不关闭，只能点 ✕ 或 Esc
    if (S.docked) return;
    if (S.pinned) return;
    if (S.busy) return;
    close();
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (!S.panel || S.panel.classList.contains('hidden')) return;
    var hadPop = hideFsPop();
    if (hideMorePop()) hadPop = true;
    if (hadPop) { e.preventDefault(); e.stopPropagation(); return; }
    e.preventDefault();
    close();
  }, true);
  window.addEventListener('resize', function () {
    if (!S.panel) return;
    if (S.resize) return;
    applyWidth();
    applyHeight();
    keepActiveTabVisible($('.askkit-tabs', S.panel));
    if (!S.panel.classList.contains('hidden')) place();
  });
  // 扩展按钮事件委托（面板只建一次）
  window.AskKit = {
    open: open, close: close, redock: redock, get current() { return S.opts; },
  };
})();
