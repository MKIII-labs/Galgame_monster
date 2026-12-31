/* 内置浏览器入口：浏览器本体在编辑器区的 #ide-preview 页签里，
   入口按钮在 IDE 活动栏（#btn-browser，模板挂载）；这里负责显示开关、桥接与点击委托。
   状态同步在 ide-core.js 的 idePreviewBindBridge 中完成。 */
'use strict';
(function () {
  const api = window.gmBrowser;
  if (!api) return;
  // 只有桌面端桥接可用时才显示 IDE 活动栏里的浏览器入口
  document.documentElement.classList.add('has-browser');
  // IDE 预览脚本按需加载：Electron 壳里等空闲再拉 ide 组并绑定桥接（不阻塞首屏），
  // 点击浏览器按钮时若组还没到，等同一个加载 promise 完成后再切换。
  const ensureIde = () => (typeof ensureIdeGroup === 'function' ? ensureIdeGroup()
    : (typeof window.gmLoadGroup === 'function' ? window.gmLoadGroup('ide') : Promise.resolve()));
  const bindBridge = () => { if (typeof idePreviewBindBridge === 'function') idePreviewBindBridge(); };
  // 空闲预取失败不打扰（真正点开浏览器 / 进 IDE 时会重试并给出失败态）
  const idleBind = () => ensureIde().then(bindBridge).catch(() => { /* 预取失败可忽略 */ });
  if (typeof idePreviewBindBridge === 'function') bindBridge();
  else if (window.requestIdleCallback) window.requestIdleCallback(idleBind, { timeout: 2000 });
  else setTimeout(idleBind, 1500);
  // 入口按钮由 IDE 模板惰性挂载：用事件委托保证挂载后直接生效
  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('#btn-browser') : null;
    if (!btn) return;
    if (typeof idePreviewToggle === 'function') idePreviewToggle();
    else {
      ensureIde().then(() => { if (typeof idePreviewToggle === 'function') idePreviewToggle(); }).catch((err) => {
        if (typeof toast === 'function') {
          toast('内置浏览器加载失败：' + ((err && err.message) || err), 'error', {
            action: { label: '重试', run: () => { if (btn && btn.click) btn.click(); } },
          });
        }
      });
    }
  });
})();
