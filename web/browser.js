/* 内置浏览器入口：浏览器本体在编辑器区的 #ide-preview 页签里，
   这里只负责顶栏按钮和桥接（状态同步在 ide-core.js 的 idePreviewBindBridge 中完成）。 */
'use strict';
(function () {
  const api = window.gmBrowser;
  if (!api) return;
  if (typeof idePreviewBindBridge === 'function') idePreviewBindBridge();
  const right = document.querySelector('.topbar-right');
  if (right && !document.getElementById('btn-browser')) {
    const btn = document.createElement('button');
    btn.id = 'btn-browser';
    btn.className = 'topbar-icon';
    btn.type = 'button';
    btn.title = '内置浏览器';
    btn.setAttribute('aria-label', '内置浏览器');
    btn.innerHTML = '<svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.7 2.6 15.3 0 18M12 3c-2.6 2.7-2.6 15.3 0 18"/></svg>';
    btn.addEventListener('click', () => {
      if (typeof idePreviewToggle === 'function') idePreviewToggle();
    });
    right.insertBefore(btn, document.getElementById('btn-inspector') || null);
  }
})();
