'use strict';
/* ============================================================
   设置模块按需加载（UX-01 首屏减重）
   ------------------------------------------------------------
   首屏不再加载 settings/search.js、dirty.js、data.js、usage.js；
   全局 openModal 先指向本包装函数，首次打开设置时再拉取 settings 分组。
   分组加载完成后由 feature-loader 的钩子调用 gmBindSettingsRuntime() 完成
   搜索框 / 键盘快捷键 / 用量面板关闭按钮等绑定。
   ============================================================ */
(function () {
  function loadSettingsGroup() {
    if (typeof window.gmLoadGroup !== 'function') return Promise.resolve();
    return window.gmLoadGroup('settings').then(() => undefined);
  }
  function bindRuntime() {
    if (bindRuntime._done) return;
    if (typeof setupSettingsSearch !== 'function') return;
    bindRuntime._done = true;
    try { setupSettingsSearch(); } catch (e) { /* 设置搜索绑定失败不影响打开 */ }
    if (typeof onSettingsKeydown === 'function') {
      document.addEventListener('keydown', onSettingsKeydown, true);
    }
    // UX-18 / UX-21：完整快捷键说明、帮助页快捷键摘要与「手机访问」面板随设置分组加载后再挂载
    if (typeof hkRenderDoc === 'function') {
      try { hkRenderDoc('#set-hk-doc'); } catch (e) { /* 说明渲染失败不影响设置 */ }
    }
    if (typeof hkRenderHelpSummary === 'function') {
      try { hkRenderHelpSummary(); } catch (e) { /* 忽略 */ }
    }
    if (typeof initMobilePane === 'function') {
      try { initMobilePane(); } catch (e) { /* 忽略 */ }
    }
    const closeUsageBtn = document.getElementById('btn-close-usage');
    if (closeUsageBtn && typeof closeUsage === 'function') closeUsageBtn.onclick = closeUsage;
  }
  window.gmBindSettingsRuntime = bindRuntime;
  window.openModal = function (opts) {
    if (typeof window.openModalReal === 'function') return window.openModalReal(opts);
    return loadSettingsGroup().then(() => {
      bindRuntime();
      if (typeof window.openModalReal === 'function') return window.openModalReal(opts);
      if (typeof toast === 'function') toast('设置模块加载失败，请刷新后重试', 'error');
    }).catch((e) => {
      if (typeof toast === 'function') {
        toast('设置模块加载失败：' + ((e && e.message) || e), 'error', {
          action: { label: '重试', run: () => { window.openModal(opts); } },
        });
      }
    });
  };
})();
