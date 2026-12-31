'use strict';
/* ============================================================
   GM 组件层交互 helper（ui-kit.js）
   ------------------------------------------------------------
   只暴露 window.GMKit，不主动初始化、不接管旧弹窗：
   - focusables(root)：弹窗内可聚焦元素列表
   - trapFocus(container, { initial })：Tab 焦点陷阱，返回 release()
   - bindDialog(overlay, { onClose, initialFocus })：ESC / 遮罩关闭、
     aria-modal 标注、关闭后焦点归还；overlay 内放 .gm-dialog
   - toast(message, options)：优先复用全局 toast，没有时使用 .gm-toast
   - copy(text)：剪贴板写入（失败时回退 execCommand）
   旧模块迁移时按需调用；无框架、无外部依赖。
   ============================================================ */
(function () {
  var FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function focusables(root) {
    if (!root) return [];
    return Array.prototype.slice.call(root.querySelectorAll(FOCUSABLE)).filter(function (el) {
      return !el.hidden && el.offsetParent !== null;
    });
  }

  function trapFocus(container, options) {
    var o = options || {};
    if (!container) return function () {};
    function onKey(e) {
      if (e.key !== 'Tab') return;
      var list = focusables(container);
      if (!list.length) return;
      var first = list[0], last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    container.addEventListener('keydown', onKey);
    var initial = o.initial || focusables(container)[0];
    if (initial && typeof initial.focus === 'function') {
      setTimeout(function () { try { initial.focus(); } catch (e) { /* 忽略失焦目标 */ } }, 0);
    }
    return function () { container.removeEventListener('keydown', onKey); };
  }

  // 弹窗默认焦点：优先 [autofocus] → 表单控件 → 非关闭按钮的可聚焦元素，避免一打开就把焦点落在右上角 × 上
  function dialogInitial(dialog) {
    var marked = dialog.querySelector('[autofocus]');
    if (marked) return marked;
    var fields = dialog.querySelectorAll('input:not([disabled]), select:not([disabled]), textarea:not([disabled])');
    for (var i = 0; i < fields.length; i += 1) {
      if (!fields[i].hidden && fields[i].offsetParent !== null) return fields[i];
    }
    var list = focusables(dialog).filter(function (el) { return !el.classList.contains('gm-dialog-close'); });
    return list[0] || focusables(dialog)[0] || null;
  }

  function bindDialog(overlay, options) {
    var o = options || {};
    if (!overlay) return { close: function () {}, dialog: null };
    var dialog = overlay.querySelector('.gm-dialog') || overlay;
    if (!dialog.hasAttribute('role')) dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    var prev = document.activeElement;
    var closed = false;
    var release = function () {};
    function onKey(e) {
      if (e.key !== 'Escape' || closed) return;
      e.preventDefault();
      close();
    }
    function onClick(e) { if (e.target === overlay) close(); }
    function close() {
      if (closed) return;
      closed = true;
      overlay.hidden = true;
      release();
      document.removeEventListener('keydown', onKey, true);
      overlay.removeEventListener('click', onClick);
      dialog.removeAttribute('aria-modal');
      if (typeof o.onClose === 'function') {
        try { o.onClose(); } catch (e) { /* 忽略回调错误 */ }
      }
      if (prev && typeof prev.focus === 'function' && document.contains(prev)) {
        try { prev.focus(); } catch (e) { /* 忽略失焦目标 */ }
      }
    }
    overlay.hidden = false;
    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('click', onClick);
    release = trapFocus(dialog, { initial: o.initialFocus || dialogInitial(dialog) });
    return { close: close, dialog: dialog };
  }

  function fallbackToast(message, options) {
    var o = options || {};
    var stack = document.getElementById('gm-toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'gm-toast-stack';
      stack.className = 'gm-toast-stack';
      stack.setAttribute('role', 'status');
      stack.setAttribute('aria-live', 'polite');
      document.body.appendChild(stack);
    }
    var el = document.createElement('div');
    el.className = 'gm-toast';
    var txt = document.createElement('span');
    txt.textContent = String(message == null ? '' : message);
    el.appendChild(txt);
    stack.appendChild(el);
    var ttl = Number(o.duration) > 0 ? Number(o.duration) : 2600;
    setTimeout(function () {
      el.remove();
      if (!stack.children.length) stack.remove();
    }, ttl);
  }

  function toast(message, options) {
    var o = options || {};
    if (typeof window.toast === 'function') {
      var kind = (o.tone === 'danger' || o.tone === 'error') ? 'error'
        : ((o.tone === 'ok' || o.tone === 'success') ? 'ok' : '');
      window.toast(message, kind, o);
      return;
    }
    fallbackToast(message, o);
  }

  function copy(text) {
    if (typeof window.copyText !== 'function') return Promise.reject(new Error('复制失败'));
    return window.copyText(text).then(function (ok) { if (!ok) throw new Error('复制失败'); });
  }

  /* 统一空状态模板（UX-12）：图标 + 一句说明 + 主/次行动按钮 / 模板入口 / 帮助深链。
     opts: { icon, title, desc, inline, actions: [{ label, onClick, primary, href }], help: { label, term } } */
  function emptyState(opts) {
    var o = opts || {};
    var box = document.createElement('div');
    box.className = 'gm-empty' + (o.inline ? ' gm-inline' : '');
    if (o.icon) {
      var ic = document.createElement('div');
      ic.className = 'gm-empty-icon';
      ic.setAttribute('aria-hidden', 'true');
      if (typeof window.icon === 'function') ic.innerHTML = window.icon(String(o.icon));
      box.appendChild(ic);
    }
    var body = document.createElement('div');
    body.className = 'gm-empty-body';
    var title = document.createElement('b');
    title.textContent = String(o.title || '暂无内容');
    body.appendChild(title);
    if (o.desc) {
      var p = document.createElement('p');
      p.textContent = String(o.desc);
      body.appendChild(p);
    }
    box.appendChild(body);
    var acts = [];
    (Array.isArray(o.actions) ? o.actions : []).forEach(function (a) {
      if (!a || !a.label) return;
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'gm-btn gm-sm ' + (a.primary ? 'gm-primary' : 'gm-subtle');
      b.textContent = String(a.label);
      if (typeof a.onClick === 'function') b.addEventListener('click', a.onClick);
      acts.push(b);
    });
    if (o.help && o.help.term) {
      var hb = document.createElement('button');
      hb.type = 'button';
      hb.className = 'gm-btn gm-ghost gm-sm';
      hb.textContent = String(o.help.label || '查看相关帮助');
      hb.addEventListener('click', function () {
        if (typeof window.gmOpenHelp === 'function') window.gmOpenHelp(o.help.term);
        else if (typeof window.toast === 'function') window.toast('可在「设置 → 帮助」查看：' + o.help.term);
      });
      acts.push(hb);
    }
    if (acts.length) {
      var row = document.createElement('div');
      row.className = 'gm-empty-actions';
      acts.forEach(function (b) { row.appendChild(b); });
      box.appendChild(row);
    }
    return box;
  }
  window.gmEmptyState = emptyState;

  /* Soft-tech：卡片指针高光 —— 委托到 document，只写入 --mx / --my，rAF 合并，不触发布局 */
  var SPOT_SELECTOR = '.nh-resume, .nh-recent-item, .nh-project-main, .hall-card, .work-task, .wv-bcard, .wv-card, .ask-card, .theme-card, .gm-card.gm-interactive';
  var spotPending = null;
  var spotRaf = 0;
  document.addEventListener('pointermove', function (e) {
    if (e.pointerType === 'touch' || !e.target || !e.target.closest) return;
    var el = e.target.closest(SPOT_SELECTOR);
    if (!el) return;
    spotPending = { el: el, x: e.clientX, y: e.clientY };
    if (spotRaf) return;
    spotRaf = requestAnimationFrame(function () {
      spotRaf = 0;
      if (!spotPending) return;
      var item = spotPending;
      spotPending = null;
      var r = item.el.getBoundingClientRect();
      item.el.style.setProperty('--mx', Math.round(item.x - r.left) + 'px');
      item.el.style.setProperty('--my', Math.round(item.y - r.top) + 'px');
    });
  }, { passive: true });

  window.GMKit = {
    focusables: focusables,
    trapFocus: trapFocus,
    bindDialog: bindDialog,
    toast: toast,
    copy: copy,
    empty: emptyState,
  };
})();
