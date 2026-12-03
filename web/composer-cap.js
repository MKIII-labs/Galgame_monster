/* ============================================================
   输入区「能力」浮层
   ------------------------------------------------------------
   把深度思考 / 联网搜索 / Agent / AI 优化从常驻工具栏收进一个浮层；
   原有按钮与 ID 不变，事件绑定不受影响。只做展示层的开合与状态提示。
   ============================================================ */
'use strict';

(function () {
  const $ = (sel) => document.querySelector(sel);
  const btn = $('#btn-cap');
  const tray = $('#cap-tray');
  const dot = $('#cap-dot');
  if (!btn || !tray) return;

  const ITEMS = [
    ['#btn-think', '深度思考'],
    ['#btn-search', '联网'],
    ['#btn-agent', 'Agent'],
  ];

  function activeNames() {
    return ITEMS.filter(([sel]) => {
      const el = $(sel);
      return el && el.classList.contains('active');
    }).map(([, name]) => name);
  }

  function sync() {
    const names = activeNames();
    if (dot) dot.classList.toggle('hidden', !names.length);
    const summary = document.querySelector('#cap-summary');
    if (summary && !summary.classList.contains('is-feedback')) {
      summary.textContent = names.length
        ? '已开启 ' + names.join(' · ')
        : '按需开启';
    }
    btn.title = names.length
      ? '能力：已开启 ' + names.join(' / ')
      : '能力：深度思考 / 联网搜索 / Agent / AI 优化';
    btn.setAttribute('aria-label', btn.title);
  }

  const hint = document.querySelector('#cap-hint');
  const DEFAULT_HINT = hint ? hint.textContent : '';
  function setHint(text) {
    if (hint) hint.textContent = text || DEFAULT_HINT;
  }
  // 能力说明不再用浏览器原生 title 黑框：悬停 / 聚焦时显示在浮层底部。
  Array.from(tray.querySelectorAll('[data-tip]')).forEach((el) => {
    const show = () => setHint(el.dataset.tip || '');
    const hide = () => setHint('');
    el.addEventListener('mouseenter', show);
    el.addEventListener('focus', show);
    el.addEventListener('mouseleave', hide);
    el.addEventListener('blur', hide);
  });

  let summaryTimer = 0;
  /** 开关结果不再弹底部黑色 toast，改在浮层标题右侧就地反馈。 */
  function flash(msg, kind) {
    const summary = document.querySelector('#cap-summary');
    if (!summary) return;
    clearTimeout(summaryTimer);
    summary.textContent = String(msg || '');
    summary.classList.toggle('is-error', kind === 'error');
    summary.classList.add('is-feedback');
    summaryTimer = setTimeout(() => {
      summary.classList.remove('is-feedback', 'is-error');
      sync();
    }, 2000);
  }

  function setOpen(open) {
    tray.classList.toggle('hidden', !open);
    btn.classList.toggle('is-open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    // 关能力浮层时顺手收起「AI 优化」的二级菜单，避免下次打开仍停在展开态
    if (!open) {
      setHint('');
      if (tray.contains(document.activeElement)) btn.focus();
      if (typeof cmpCloseImproveMenu === 'function') cmpCloseImproveMenu();
    }
    if (open) {
      const first = tray.querySelector('button:not([disabled])');
      if (first) setTimeout(() => first.focus(), 0);
    }
  }

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(tray.classList.contains('hidden'));
  });

  document.addEventListener('click', (e) => {
    if (tray.classList.contains('hidden')) return;
    const t = e.target;
    if (t && t.closest && (t.closest('#cap-tray') || t.closest('#btn-cap'))) return;
    setOpen(false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !tray.classList.contains('hidden')) setOpen(false);
  });

  const left = $('.toolbar-left');
  if (left) {
    new MutationObserver(sync).observe(left, {
      subtree: true, attributes: true, attributeFilter: ['class'],
    });
  }
  sync();

  window.uiCap = { close: () => setOpen(false), sync, flash };
})();
