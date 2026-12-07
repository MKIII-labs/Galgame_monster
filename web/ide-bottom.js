/* ============================================================
   IDE 底部面板页签（终端 / 问题 / 大纲 / 结果）
   ------------------------------------------------------------
   #ide-term 与 #ide-intel 的实现、事件与快捷键全部沿用原代码；
   这里只负责：
   - 统一页签栏与显隐（一次只显示一个面板）；
   - 把问题 / 大纲的数量与「结果」页签可用性同步到共享页签；
   - 关闭按钮同时关闭两个面板。
   ============================================================ */
'use strict';

/* IDE 面板是惰性挂载的（<template id="tpl-ide-panel">）：面板挂载完成后再取节点绑定。 */
function ideBottomBind() {
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const wrap = $('#ide-bottom');
  const term = $('#ide-term');
  const intel = $('#ide-intel');
  if (!wrap || !term || !intel) return;
  if (wrap.dataset.ibound === '1') return;
  wrap.dataset.ibound = '1';

  const tabs = $$('#ide-bottom .ide-bottom-tab');
  const closeBtn = $('#ide-bottom-close');
  const head = $('#ide-bottom .ide-bottom-head');
  const isOpen = (el) => !!el && !el.classList.contains('hidden');
  const intelTab = () => {
    const b = $('#ide-intel .ide-intel-tab.active');
    return b ? b.dataset.intelTab : '';
  };
  // 记住上次看的面板页签，Ctrl+J 重新打开时回到那一页
  let lastKind = 'term';
  try { lastKind = localStorage.getItem('gm.ide.panelTab') || 'term'; } catch (e) { /* 隐私模式 */ }

  function sync() {
    const termOn = isOpen(term);
    const intelOn = isOpen(intel);
    wrap.classList.toggle('hidden', !termOn && !intelOn);
    const curKind = termOn ? 'term' : (intelOn ? intelTab() : '');
    if (curKind) {
      lastKind = curKind;
      try { localStorage.setItem('gm.ide.panelTab', curKind); } catch (e) { /* 忽略 */ }
    }

    tabs.forEach((b) => {
      const kind = b.dataset.btab;
      const on = (kind === 'term' && termOn) || (intelOn && kind === intelTab());
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });

    const pc = $('#ide-bottom-pcount');
    const oc = $('#ide-bottom-ocount');
    const srcP = $('#ide-intel-pcount');
    const srcO = $('#ide-intel-ocount');
    if (pc) pc.textContent = srcP ? (srcP.textContent || '').trim() : '';
    if (oc) oc.textContent = srcO ? (srcO.textContent || '').trim() : '';

    const srcR = $('#ide-intel .ide-intel-tab[data-intel-tab="results"]');
    const dstR = tabs.find((b) => b.dataset.btab === 'results');
    if (dstR) dstR.classList.toggle('hidden', !srcR || srcR.classList.contains('hidden'));
  }

  function select(kind) {
    if (kind === 'term') {
      if (typeof ideTermToggle === 'function') ideTermToggle(true);
    } else if (typeof ideIntelToggle === 'function') {
      // 直接走 ideIntelToggle：它会切页签、打开 #ide-intel 并收起终端。
      // 不能只 btn.click()——那个处理器只更新内容，不改显隐，从关闭态点页签会打不开面板。
      ideIntelToggle(kind, true);
    }
    setTimeout(sync, 0);
  }

  tabs.forEach((b) => {
    b.onclick = () => select(b.dataset.btab);
  });

  if (closeBtn) {
    closeBtn.onclick = () => {
      if (isOpen(term) && typeof ideTermToggle === 'function') ideTermToggle(false);
      if (isOpen(intel) && typeof ideIntelToggle === 'function') ideIntelToggle(null, false);
      setTimeout(sync, 0);
    };
  }

  // Ctrl+J：有面板就全部收起，否则回到上次看的页签
  function toggle() {
    if (isOpen(term) || isOpen(intel)) {
      if (isOpen(term) && typeof ideTermToggle === 'function') ideTermToggle(false);
      if (isOpen(intel) && typeof ideIntelToggle === 'function') ideIntelToggle(null, false);
      setTimeout(sync, 0);
    } else {
      select(lastKind || 'term');
    }
  }

  // 双击面板标题栏 = 最大化 / 还原（VS Code 的 panel maximize）
  function maxToggle(force) {
    const max = (typeof force === 'boolean') ? force : !wrap.classList.contains('max');
    wrap.classList.toggle('max', max);
    const main = document.querySelector('.ide-main');
    if (main) main.classList.toggle('max-panel', max);
    if (typeof state !== 'undefined' && state.ideEditor) {
      try { state.ideEditor.layout(); } catch (err) { /* 忽略 */ }
    }
    setTimeout(sync, 0);
  }

  if (head) {
    head.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      maxToggle();
    });
  }

  new MutationObserver(sync).observe(term, { attributes: true, attributeFilter: ['class'] });
  new MutationObserver(sync).observe(intel, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class'],
  });

  sync();
  window.ideBottom = { sync, select, toggle, maxToggle };
}

document.addEventListener('gm:panel-mounted', (e) => {
  if (e.detail && e.detail.id === 'ide-panel') ideBottomBind();
});
ideBottomBind();
