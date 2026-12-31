'use strict';
/* ============================================================
   本机服务连接状态（UX-08）
   ------------------------------------------------------------
   api() 在 fetch 层失败（网络中断 / 后端未启动）时通知这里：
   - 顶部显示不阻塞的细横幅「本机服务连接中断，正在重连…」；
   - 每 3 秒探测一次 /api/health，恢复后自动收起并提示「已恢复连接」；
   - 已加载的内容与本地输入草稿不受影响（横幅只是提示，不遮挡操作）。
   ============================================================ */
(function () {
  const RETRY_MS = 3000;
  const st = { offline: false, netOff: false, timer: 0, probing: false, lastError: '' };
  function bannerEl() { return document.getElementById('gm-offline-banner'); }
  function render() {
    const b = bannerEl();
    if (!b) return;
    if (!st.offline && !st.netOff) { b.classList.add('hidden'); return; }
    b.classList.remove('hidden');
    const netOnly = st.netOff && !st.offline;
    b.classList.toggle('is-net', netOnly);
    const t = b.querySelector('.gm-offline-text');
    if (t) {
      t.textContent = netOnly
        ? '网络连接已断开，恢复后会自动重连…'
        : '本机服务连接中断，正在重连…（已加载的内容仍可查看）';
    }
  }
  async function probe() {
    if (st.probing) return;
    st.probing = true;
    try {
      const r = await fetch('/api/health', {
        method: 'GET', cache: 'no-store',
        headers: (typeof authHeaders === 'function') ? authHeaders() : {},
      });
      if (r && r.ok) reportSuccess();
    } catch (e) { /* 仍不可达：等下一次探测 */ }
    st.probing = false;
  }
  function startProbe() {
    if (st.timer) return;
    st.timer = setInterval(probe, RETRY_MS);
  }
  function stopProbe() {
    if (!st.timer) return;
    clearInterval(st.timer);
    st.timer = 0;
  }
  function reportFailure(err) {
    st.lastError = String((err && err.message) || err || '');
    if (!st.offline) {
      st.offline = true;
      render();
    }
    startProbe();
  }
  function reportSuccess() {
    const was = st.offline;
    st.offline = false;
    st.netOff = false;
    stopProbe();
    render();
    if (was && typeof window.toast === 'function') window.toast('已恢复连接', 'ok');
  }
  function bind() {
    const btn = document.getElementById('gm-offline-retry');
    if (btn && !btn._gmBound) {
      btn._gmBound = true;
      btn.addEventListener('click', () => { probe(); });
    }
    window.addEventListener('online', () => { st.netOff = false; render(); probe(); });
    window.addEventListener('offline', () => { st.netOff = true; render(); });
    try { if (navigator.onLine === false) { st.netOff = true; render(); } } catch (e) { /* 忽略 */ }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
  window.gmNetStatus = {
    reportFailure: reportFailure,
    reportSuccess: reportSuccess,
    probe: probe,
    isOffline: () => st.offline,
  };
})();
