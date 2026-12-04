'use strict';

/* 使用时长计时器
   只统计「窗口可见 + 窗口聚焦 + 2 分钟内有操作」的时段，每 10 秒向后端报一次心跳。
   切后台 / 失焦 / 长时间无操作会立即暂停；关窗前补发最后一次，最多丢 10 秒。
   不采集内容、按键、文件路径或窗口标题，只上报时长与所在界面分类。 */

(function () {
  if (window.__gmActivityStarted) return;
  window.__gmActivityStarted = true;

  const HEARTBEAT_MS = 10000;
  const IDLE_MS = 120000;
  const session = 'act_' + Date.now().toString(36) + '_'
    + Math.random().toString(36).slice(2, 10);

  let seq = 0;
  let lastInputAt = Date.now();
  let lastState = '';
  let lastCategory = '';
  let closing = false;

  function visible(id) {
    const el = document.getElementById(id);
    return !!el && !el.classList.contains('hidden');
  }

  /* 分类只看「你现在在哪个界面」，不读内容：
       阅读器 / 知识库 / 笔记 → 阅读与知识；设置或其它弹窗 → 设置与维护；
       其余按顶部工作区模式归类。 */
  function currentCategory() {
    const reader = document.querySelector('.rd-root.rd-ws');
    if (reader && !reader.classList.contains('hidden')) return 'learn';
    if (visible('notes-modal') || visible('kb-modal')) return 'learn';
    if (visible('modal')) return 'system';
    if (document.querySelector('.modal:not(.hidden)')) return 'system';
    const mode = (typeof state !== 'undefined' && state && state.uiMode) || 'solo';
    if (mode === 'ide') return 'code';
    if (mode === 'hall') return 'hall';
    if (mode === 'work') return 'work';
    if (mode === 'plugins') return 'system';
    return 'chat';
  }

  function currentState() {
    if (document.visibilityState === 'hidden') return 'hidden';
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return 'blur';
    if (Date.now() - lastInputAt >= IDLE_MS) return 'idle';
    return 'active';
  }

  function ping(state, stopAt) {
    if (closing && state !== 'hidden') return;
    const body = {
      session,
      state,
      category: currentCategory(),
      ts: Date.now(),
      seq: ++seq,
    };
    if (stopAt) body.stop_at = stopAt;
    const token = typeof TOKEN !== 'undefined' ? TOKEN : '';
    try {
      fetch('/api/activity/ping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
        body: JSON.stringify(body),
        keepalive: state !== 'active',
      }).catch(function () { /* 计时失败不影响正常使用 */ });
    } catch (e) { /* 忽略 */ }
  }

  function sync() {
    const now = Date.now();
    const st = currentState();
    const cat = currentCategory();
    if (st === 'active') {
      // 首次进入活跃或分类变化时立刻报一次，让后端换段；
      // 平时由 beat() 每 10 秒续一次。
      if (lastState !== 'active' || cat !== lastCategory) {
        ping('active', 0);
        lastCategory = cat;
      }
      lastState = 'active';
      return;
    }
    if (lastState !== st) {
      // 闲置：只计到「最后一次操作 + 2 分钟」；失焦 / 隐藏：计到当前时刻。
      const stop = st === 'idle' ? Math.min(now, lastInputAt + IDLE_MS) : now;
      ping(st, stop);
      lastState = st;
      lastCategory = cat;
    }
  }

  function beat() {
    if (currentState() !== 'active') {
      sync();
      return;
    }
    ping('active', 0);
    lastState = 'active';
    lastCategory = currentCategory();
  }

  function markInput() {
    lastInputAt = Date.now();
    if (lastState !== 'active') sync();
  }

  ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (name) {
    document.addEventListener(name, markInput, { passive: true, capture: true });
  });
  document.addEventListener('pointermove', markInput, { passive: true, capture: true });
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('focus', sync);
  window.addEventListener('blur', sync);
  window.addEventListener('pagehide', function () {
    if (closing) return;
    closing = true;
    ping('hidden', Date.now());
  });
  // 从往返缓存恢复：重新建立基线，避免把离开期间算成使用时长。
  window.addEventListener('pageshow', function () {
    closing = false;
    lastState = '';
    lastCategory = '';
    lastInputAt = Date.now();
    sync();
  });

  // 初始状态可能已经是 active（窗口已聚焦），先报一次建立基线。
  sync();
  setInterval(sync, 5000);
  setInterval(beat, HEARTBEAT_MS);
})();
