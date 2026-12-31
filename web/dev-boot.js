'use strict';
/* ============================================================
   开发者模式按需加载（UX-01 首屏减重）
   ------------------------------------------------------------
   dev.js 约 33KB，首屏不解析：只在「已解锁 / 存在实验开关 /
   打开设置 → 系统维护（data 页）/ 点应用信息行」时才动态加载。
   开发者入口与连点版本号 7 次解锁的行为保持不变。
   ============================================================ */
(function () {
  function hasDevState() {
    try {
      if (localStorage.getItem('gm.devMode.v1') === '1') return true;
      const f = JSON.parse(localStorage.getItem('gm.devFlags.v1') || '{}') || {};
      return Object.keys(f).some((k) => !!f[k]);
    } catch (e) { return false; }
  }
  let loading = null;
  function loadDev() {
    if (window.__gmDevLoaded) return Promise.resolve(window.gmDev || null);
    if (loading) return loading;
    loading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      let url = '/static/dev.js';
      const v = window.__GM_ASSET_V && window.__GM_ASSET_V['/static/dev.js'];
      if (v) url += '?v=' + encodeURIComponent(v);
      s.src = url;
      s.async = true;
      s.onload = () => { loading = null; window.__gmDevLoaded = true; resolve(window.gmDev || null); };
      s.onerror = () => { loading = null; reject(new Error('开发者模块加载失败')); };
      document.body.appendChild(s);
    });
    return loading;
  }
  window.gmLoadDev = loadDev;
  // 已解锁 / 存在实验开关：启动就加载（要应用开关效果并注册开发者页）
  if (hasDevState()) {
    loadDev().catch((e) => console.warn('[开发者模式] 加载失败', e));
    return;
  }
  // 打开设置 → 系统维护，或点击应用信息行（连点版本号入口）时再加载
  document.addEventListener('click', (e) => {
    const t = e.target && e.target.closest
      ? e.target.closest('.snav-btn[data-tab="data"], #appinfo-body .appinfo-row') : null;
    if (t) loadDev().catch(() => { /* 加载失败只影响隐藏的开发者页 */ });
  }, true);
})();
