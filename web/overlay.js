'use strict';
/* ============================================================
   统一浮层管理器（UX-09）
   ------------------------------------------------------------
   所有浮层（命令中心 / 通知中心 / 能力浮层 / AskKit / SelKit / IDE 浮层…）
   通过 gmOverlay.open() 注册后统一获得：
   - 层级栈：Esc 只关最顶层（支持 onEsc 自行消化，如浮层内二级视图返回）；
   - Tab 焦点陷阱（按需，trap:false 时保留浮层自己的键盘语义）；
   - 背景 inert（按需）：沿根节点逐级把兄弟节点设为 inert，关闭后恢复；
   - 关闭后焦点归还触发元素；叠层关闭时焦点回到下一层的面板；
   - 初始焦点策略：Element / 'first' / 'input' / 'primary' / 'cancel' / 'none'。
   与 gmDialog 协作：gmDialog 打开时由它自己处理 Esc / Tab（核心层优先），
   关闭后通知本管理器重新同步背景 inert。
   ============================================================ */
(function () {
  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),'
    + 'select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  const stack = [];
  let inerted = [];
  let seq = 0;
  let lastDown = null;
  let lastDownAt = 0;

  function focusables(root) {
    if (!root) return [];
    return Array.from(root.querySelectorAll(FOCUSABLE)).filter((el) => (
      el.getClientRects().length && el.getAttribute('aria-hidden') !== 'true'));
  }
  function topItem() { return stack.length ? stack[stack.length - 1] : null; }
  function dialogOpen() {
    return !!(window.gmDialog && typeof window.gmDialog.isOpen === 'function' && window.gmDialog.isOpen());
  }
  function clearInert() {
    inerted.forEach((el) => { try { el.removeAttribute('inert'); } catch (e) { /* 忽略 */ } });
    inerted = [];
  }
  /* 背景 inert：根节点可能在 #app 内部，所以要沿祖先链逐级把「非祖先链」的兄弟节点设为 inert。
     只记录并恢复我们自己加过的节点。 */
  function syncInert() {
    clearInert();
    const cur = topItem();
    if (!cur || cur.inert === false) return;
    if (cur.inertTargets) {
      const list = typeof cur.inertTargets === 'function' ? cur.inertTargets() : cur.inertTargets;
      (Array.isArray(list) ? list : [list]).forEach((t) => {
        const el = typeof t === 'string' ? document.querySelector(t) : t;
        if (!el || el === cur.root || cur.root.contains(el) || el.contains(cur.root)) return;
        if (!el.hasAttribute('inert')) { el.setAttribute('inert', ''); inerted.push(el); }
      });
      return;
    }
    let node = cur.root;
    while (node && node !== document.body && node.parentElement) {
      const parent = node.parentElement;
      Array.from(parent.children).forEach((sib) => {
        if (sib === node) return;
        const tag = String(sib.tagName || '').toUpperCase();
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' || tag === 'TEMPLATE') return;
        if (!sib.hasAttribute('inert')) {
          sib.setAttribute('inert', '');
          inerted.push(sib);
        }
      });
      node = parent;
    }
  }
  function resolveInitial(item) {
    const init = item.initial;
    const panel = item.panel || item.root;
    if (init && init.nodeType === 1) return init;
    if (typeof init === 'function') {
      try { return init(panel); } catch (e) { return null; }
    }
    if (init === 'none') return null;
    if (init === 'input') {
      const el = panel.querySelector('input:not([disabled]):not([type="hidden"]),textarea:not([disabled]),select:not([disabled])');
      if (el && el.getClientRects().length) return el;
    }
    if (init === 'cancel') {
      const el = panel.querySelector('[data-gm-cancel], .gm-dialog-cancel, .cancel');
      if (el) return el;
    }
    if (init === 'primary') {
      const el = panel.querySelector('[data-gm-initial], .gm-primary, [type="submit"]');
      if (el) return el;
    }
    const list = focusables(panel);
    const nonClose = list.find((el) => !el.classList.contains('gm-dialog-close')
      && !/^(关闭|close)$/i.test(String(el.getAttribute('aria-label') || el.title || '').trim()));
    return nonClose || list[0] || (panel.hasAttribute && panel.hasAttribute('tabindex') ? panel : null);
  }
  function applyFocus(item) {
    if (!item || item.closed) return;
    if (item.root && item.root.contains(document.activeElement) && document.activeElement !== document.body) return;
    const el = resolveInitial(item);
    if (!el || typeof el.focus !== 'function') return;
    try { el.focus({ preventScroll: true }); } catch (e) {
      try { el.focus(); } catch (e2) { /* 不可聚焦就保持现状 */ }
    }
  }

  function open(def) {
    const o = def || {};
    if (!o.root) return null;
    const id = String(o.id || ('ov-' + (++seq)));
    const same = stack.find((x) => x.id === id && !x.closed);
    if (same) {
      const cb = same.onClose;
      if (cb) same.onClose = null;
      same.close('reopen');
      same.onClose = cb;
    }
    const act = document.activeElement;
    const recent = lastDown && (Date.now() - lastDownAt < 1500) && document.contains(lastDown);
    const prevFocus = recent ? lastDown : ((act && act !== document.body) ? act : lastDown);
    const item = {
      id: id,
      root: o.root,
      panel: o.panel || o.root,
      trap: o.trap !== false,
      inert: o.inert !== false,
      esc: o.esc !== false,
      initial: o.initial != null ? o.initial : 'first',
      onClose: typeof o.onClose === 'function' ? o.onClose : null,
      onEsc: typeof o.onEsc === 'function' ? o.onEsc : null,
      inertTargets: o.inertTargets || null,
      restoreFocus: o.restoreFocus !== false,
      prevFocus: prevFocus,
      closed: false,
    };
    item.isClosed = () => item.closed;
    item.close = (reason) => closeItem(item, reason);
    stack.push(item);
    syncInert();
    setTimeout(() => { if (!item.closed && topItem() === item) applyFocus(item); }, 0);
    return item;
  }

  function closeItem(item, reason) {
    if (!item || item.closed) return;
    item.closed = true;
    const i = stack.indexOf(item);
    if (i >= 0) stack.splice(i, 1);
    syncInert();
    if (item.onClose) {
      try { item.onClose(reason || 'api'); } catch (e) { console.error('[浮层] 关闭回调失败', e); }
    }
    const nxt = topItem();
    if (nxt) {
      if (!nxt.root.contains(document.activeElement)) {
        setTimeout(() => { if (topItem() === nxt) applyFocus(nxt); }, 0);
      }
      return;
    }
    if (!item.restoreFocus) return;
    const pf = item.prevFocus;
    if (pf && pf !== document.body && document.contains(pf) && typeof pf.focus === 'function') {
      try { pf.focus({ preventScroll: true }); } catch (e) { /* 触发元素可能已不可聚焦 */ }
    }
  }

  /* 全局键盘：Esc 只关栈顶；Tab 在栈顶浮层内循环（浮层自己处理 Tab 时不抢）。 */
  document.addEventListener('keydown', (e) => {
    if (!stack.length) return;
    if (dialogOpen()) return;                         // 弹窗平台（gmDialog）优先处理它自己那层
    const cur = topItem();
    if (!cur) return;
    if (e.key === 'Escape') {
      if (cur.esc === false) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (typeof cur.onEsc === 'function') {
        let handled = false;
        try { handled = cur.onEsc(e) === true; } catch (err) { handled = false; }
        if (handled) return;
      }
      cur.close('esc');
      return;
    }
    if (e.key === 'Tab' && cur.trap) {
      const panel = cur.panel || cur.root;
      const f = focusables(panel);
      const active = document.activeElement;
      if (!f.length) {
        if (!panel.contains(active)) { e.preventDefault(); if (panel.focus) try { panel.focus(); } catch (err) { /* 忽略 */ } }
        return;
      }
      const first = f[0];
      const last = f[f.length - 1];
      if (!cur.root.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }, true);

  document.addEventListener('pointerdown', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('button, a, [role="button"], [tabindex]') : null;
    if (t) { lastDown = t; lastDownAt = Date.now(); }
  }, true);

  window.gmOverlay = {
    open: open,
    closeTop: (reason) => {
      const t = topItem();
      if (!t) return false;
      t.close(reason || 'api');
      return true;
    },
    closeAll: (reason) => {
      while (stack.length) stack[stack.length - 1].close(reason || 'api');
    },
    isOpen: (id) => (id ? stack.some((x) => x.id === id && !x.closed) : stack.length > 0),
    top: () => { const t = topItem(); return t ? t.id : ''; },
    stack: () => stack.map((x) => x.id),
    sync: syncInert,
    focusables: focusables,
  };
})();
