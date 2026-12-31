'use strict';
/* ============================================================
   页面切换过渡（顶层工作区 / 大厅 / 工作台 / 设置页签 / 大面板）
   ------------------------------------------------------------
   - 顶层工作区用 View Transitions API：只给 #main 命名过渡组，
     侧栏 / 顶栏保持不动，避免整窗一起动。
   - 内层页面（大厅模块、工作台视图、设置页签…）用 .page-in
     （淡入 + 4px 上移），不 snapshot，重内容不会掉帧。
   - 不支持 API / 减弱动效 / 页面不可见时直接切换，保证不卡死。
   ============================================================ */
(function () {
  function reducedMotion() {
    return !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  }
  /* 单块内容的入场：淡入 + 轻微上移（可重复触发） */
  function gmPageIn(el) {
    if (!el || reducedMotion()) return;
    if (typeof replayEnter === 'function') { replayEnter(el, 'page-in'); return; }
    el.classList.remove('page-in');
    void el.offsetWidth;
    el.classList.add('page-in');
  }
  /* 统一列表项动效（UX-16）：插入 / 删除走同一套 --t-* 过渡；减弱动效与页面不可见时即时完成。
     页面不可见时不播动画，避免 CSS 动画时间线冻结把首帧 opacity:0 留在屏幕上。 */
  function gmAnimIn(el) {
    if (!el || reducedMotion() || document.hidden) return;
    if (typeof replayEnter === 'function') { replayEnter(el, 'gm-anim-in'); return; }
    el.classList.remove('gm-anim-in');
    void el.offsetWidth;
    el.classList.add('gm-anim-in');
  }
  function gmAnimOut(el, done) {
    const cb = typeof done === 'function' ? done : null;
    if (!el) { if (cb) cb(); return; }
    if (reducedMotion() || document.hidden) {
      if (el.parentNode) el.remove();
      if (cb) cb();
      return;
    }
    let fired = false;
    const fin = () => {
      if (fired) return;
      fired = true;
      el.removeEventListener('animationend', fin);
      if (el.parentNode) el.remove();
      if (cb) cb();
    };
    el.classList.add('gm-anim-out');
    el.addEventListener('animationend', fin);
    setTimeout(fin, 240);
  }
  /* 顶层切换：优先 View Transitions；否则执行 run 并给 fallbackEl 补一次入场。
     onFallback：没有快照能力时，需要额外给新内容加入场的回调。 */
  function gmPageTransition(run, fallbackEl, onFallback) {
    const fallback = () => {
      if (typeof onFallback === 'function') onFallback();
      else gmPageIn(fallbackEl);
    };
    if (typeof run !== 'function') return;
    if (document.hidden || reducedMotion() || !document.startViewTransition) {
      run();
      fallback();
      return;
    }
    if (window.__gmPageTx) { run(); return; }     // 连续点击：直接切，不排队
    window.__gmPageTx = true;
    let tx = null;
    try {
      tx = document.startViewTransition(() => { run(); });
    } catch (e) {
      window.__gmPageTx = false;
      run();
      fallback();
      return;
    }
    const done = () => { window.__gmPageTx = false; };
    if (tx && tx.finished && tx.finished.then) tx.finished.then(done, done);
    else done();
  }
  /* 入口悬停预热：只加载一次，失败不影响点击后的正常加载（真正进入时会重试并走 gmAsyncPanel 兜底） */
  function gmPrefetchGroup(kind) {
    if (!kind || typeof window.gmLoadGroup !== 'function') return;
    try {
      window.gmLoadGroup(kind).catch(() => { /* 预热失败可忽略：点击进入时会重新加载 */ });
    } catch (e) { /* 预热失败可忽略：点击进入时会重新加载 */ }
  }
  /* 骨架 markup：settings 等用 innerHTML 的地方也复用这一套（行宽递减 + 读屏旁白） */
  function gmSkeletonHtml(rows) {
    const n = Number(rows) || 4;
    const widths = [38, 100, 88, 96, 74, 90, 62];   // 首行标题短，其余逐行收窄
    let s = '<div class="page-skeleton skeleton" aria-busy="true">';
    for (let i = 0; i < n; i += 1) {
      s += '<div class="sk-line" style="width:' + widths[i % widths.length] + '%"></div>';
    }
    s += '<span class="gm-sr-only" role="status" aria-live="polite">正在加载…</span></div>';
    return s;
  }
  function gmSkeleton(el, rows) {
    if (!el) return;
    gmSkeletonClear(el);
    el.insertAdjacentHTML('beforeend', gmSkeletonHtml(rows));
  }
  function gmSkeletonClear(el) {
    if (!el) return;
    const box = el.querySelector(':scope > .page-skeleton');
    if (box) box.remove();
  }
  /* 统一的行内加载旁白（转圈 + 一句状态）。extraClass 用于沿用各模块的定位容器，
     例如知识库图谱的绝对定位骨架、工作台 AI 面板的行内占位。 */
  function gmLoadingHtml(text, extraClass) {
    const cls = 'gm-loading' + (extraClass ? ' ' + extraClass : '');
    return '<div class="' + cls + '" role="status" aria-live="polite"><span class="gm-spin" aria-hidden="true"></span>'
      + '<span>' + escapeHtml(text || '正在加载…') + '</span></div>';
  }
  /* ============================================================
     异步三态面板（UX-08）
     ------------------------------------------------------------
     任何懒加载 / 异步面板统一「加载中 / 空状态 / 失败」三态：
     - 加载中：骨架屏 + aria-busy；8 秒后追加「仍在加载，可检查网络或重试」；
       20 秒仍未完成则转为超时失败态（重试 / 复制诊断 / 打开运行观测）。
     - 失败：展示用户可理解的原因 + 下一步建议 + 重试 / 复制诊断 / 打开运行观测，
       同时写入通知中心「系统」，避免关掉页面就找不到。
     - 空状态：opts.emptyWhen(value) 为真时渲染统一 gmEmptyState 模板。
     用法：gmAsyncPanel(el, loader, { label, rows, emptyWhen, empty, slowMs, timeoutMs, key, onReady, onError })
     loader 负责把内容渲染进 el 并返回结果；成功后面板自动移除。
     返回 Promise<{ ok, value } | { ok: false, error }>（不 reject，调用方不必再兜 unhandledrejection）。
     ============================================================ */
  const ASYNC_SLOW_MS = 8000;
  const ASYNC_TIMEOUT_MS = 20000;
  function asyncEsc(v) {
    return (typeof escapeHtml === 'function' ? escapeHtml(String(v == null ? '' : v))
      : String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])));
  }
  function asyncFailId(key) { return key ? 'gm-async-fail-' + String(key).replace(/[^\w-]/g, '') : ''; }
  function asyncDiagText(title, err) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const ts = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
      + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    return ['[模块加载失败] ' + title,
      '原因：' + ((err && err.message) || err || '未知'),
      '时间：' + ts,
      '地址：' + (typeof location !== 'undefined' ? location.href : ''),
      'UA：' + (typeof navigator !== 'undefined' ? navigator.userAgent : '')].join('\n');
  }
  function asyncOpenObserve() {
    if (typeof window.openModal === 'function') { try { window.openModal({ tab: 'observe' }); return; } catch (e) { /* 回退 */ } }
    if (typeof window.gmOpenSettings === 'function') { try { window.gmOpenSettings({ tab: 'observe' }); return; } catch (e) { /* 回退 */ } }
    if (typeof window.toast === 'function') window.toast('可在「设置 → 系统 → 运行观测」查看', 'error');
  }
  function asyncBtn(text, cls, fn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = text;
    b.addEventListener('click', fn);
    return b;
  }
  function gmAsyncClearError(key) {
    const id = asyncFailId(key);
    const el = id ? document.getElementById(id) : null;
    if (el) el.remove();
  }
  /* 只渲染失败态（用于非 Promise 形式、但需要统一失败出口的调用点） */
  function gmErrorPanel(el, opts) {
    if (!el) return null;
    const o = opts || {};
    const label = String(o.label || '内容');
    const err = o.error || null;
    const title = String(o.title || (label + '加载失败'));
    const reason = String((err && err.message) || err || o.reason || '加载失败，请稍后重试');
    const wrap = document.createElement('div');
    wrap.className = 'gm-async-panel is-error';
    wrap.setAttribute('role', 'alert');
    if (o.key) wrap.id = asyncFailId(o.key);
    wrap.innerHTML = '<div class="gm-async-ico" aria-hidden="true">!</div>'
      + '<div class="gm-async-main">'
      + '<b class="gm-async-title">' + asyncEsc(title) + '</b>'
      + '<p class="gm-async-desc">' + asyncEsc(reason) + '</p>'
      + '<p class="gm-async-hint">可能是网络中断、本机服务未启动，或静态资源缺失。可以先重试；仍然失败时打开运行观测，或复制诊断信息反馈。</p>'
      + '<div class="gm-async-actions"></div></div>';
    const acts = wrap.querySelector('.gm-async-actions');
    if (typeof o.onRetry === 'function') {
      const retryBtn = asyncBtn('重试', 'gm-btn gm-primary gm-sm', () => {
        if (retryBtn.disabled) return;
        retryBtn.disabled = true;
        let p = null;
        try { p = o.onRetry(); } catch (e) { p = null; }
        if (p && typeof p.then === 'function') {
          p.then(() => { if (retryBtn.isConnected) retryBtn.disabled = false; },
            () => { if (retryBtn.isConnected) retryBtn.disabled = false; });
        } else if (retryBtn.isConnected) {
          retryBtn.disabled = false;
        }
      });
      acts.appendChild(retryBtn);
    }
    acts.appendChild(asyncBtn('复制诊断', 'gm-btn gm-subtle gm-sm', () => {
      const text = asyncDiagText(title, err || reason);
      if (typeof window.copyTextNotice === 'function') window.copyTextNotice(text, { okMsg: '诊断信息已复制' });
      else if (typeof window.copyText === 'function') window.copyText(text);
    }));
    acts.appendChild(asyncBtn('打开运行观测', 'gm-btn gm-ghost gm-sm', asyncOpenObserve));
    acts.appendChild(asyncBtn('查看相关帮助', 'gm-btn gm-ghost gm-sm', () => {
      if (typeof window.gmOpenHelp === 'function') window.gmOpenHelp('出错 报错 诊断 恢复');
      else if (typeof window.toast === 'function') window.toast('可在「设置 → 帮助」查看常见问题', 'error');
    }));
    el.innerHTML = '';
    el.appendChild(wrap);
    if (typeof window.gmRecordSystemError === 'function') {
      try {
        window.gmRecordSystemError(title + '：' + reason,
          (typeof o.onRetry === 'function') ? { label: '重试', run: () => o.onRetry() } : null);
      } catch (e) { /* 记录失败不影响失败态展示 */ }
    }
    return wrap;
  }
  /* 统一三态面板：见上方说明。el 会被接管，loader 负责渲染成功内容。 */
  function gmAsyncPanel(el, loader, opts) {
    const o = opts || {};
    const label = String(o.label || '内容');
    const slowMs = (typeof o.slowMs === 'number' && o.slowMs >= 0) ? o.slowMs : ASYNC_SLOW_MS;
    const timeoutMs = (typeof o.timeoutMs === 'number' && o.timeoutMs > 0) ? o.timeoutMs : ASYNC_TIMEOUT_MS;
    if (!el || typeof loader !== 'function') return Promise.resolve({ ok: false, error: new Error('缺少加载器') });
    let attempt = 0;
    let done = false;
    let slowTimer = 0;
    let timeoutTimer = 0;
    function clearTimers() {
      if (slowTimer) { clearTimeout(slowTimer); slowTimer = 0; }
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = 0; }
    }
    function removePanel() {
      const p = el.querySelector(':scope > .gm-async-panel');
      if (p) p.remove();
      el.removeAttribute('aria-busy');
    }
    function renderLoading() {
      el.setAttribute('aria-busy', 'true');
      el.innerHTML = '<div class="gm-async-panel is-loading">'
        + '<div class="gm-async-skeleton">' + gmSkeletonHtml(Number(o.rows) || 4) + '</div>'
        + '<div class="gm-async-slow hidden" role="status">'
        + '<span class="gm-spin" aria-hidden="true"></span>'
        + '<span class="gm-async-slow-text">仍在加载，可检查网络或重试</span>'
        + '<button type="button" class="gm-btn gm-subtle gm-sm" data-async-slow-retry>重试</button>'
        + '</div></div>';
      const slowBtn = el.querySelector('[data-async-slow-retry]');
      if (slowBtn) slowBtn.addEventListener('click', () => { run(); });
    }
    function renderEmpty() {
      el.removeAttribute('aria-busy');
      el.innerHTML = '';
      const cfg = (o.empty && typeof o.empty === 'object') ? o.empty : { title: o.empty ? String(o.empty) : '暂无内容' };
      if (typeof window.gmEmptyState === 'function') {
        el.appendChild(window.gmEmptyState(cfg));
      } else {
        const d = document.createElement('div');
        d.className = 'gm-empty';
        d.innerHTML = '<b>' + asyncEsc(cfg.title || '暂无内容') + '</b>'
          + (cfg.desc ? '<p>' + asyncEsc(cfg.desc) + '</p>' : '');
        el.appendChild(d);
      }
    }
    function showError(err, timeout) {
      clearTimers();
      const title = timeout ? (label + '加载超时') : (label + '加载失败');
      gmErrorPanel(el, { label: label, title: title, error: err, key: o.key, onRetry: () => run().then(() => undefined) });
      if (typeof o.onError === 'function') {
        try { o.onError(err, !!timeout); } catch (e) { /* 回调失败不影响失败态 */ }
      }
    }
    function run() {
      const token = ++attempt;
      done = false;
      clearTimers();
      gmAsyncClearError(o.key);
      renderLoading();
      slowTimer = setTimeout(() => {
        if (done || token !== attempt) return;
        const s = el.querySelector('.gm-async-slow');
        if (s) s.classList.remove('hidden');
      }, slowMs);
      timeoutTimer = setTimeout(() => {
        if (done || token !== attempt) return;
        done = true;
        showError(new Error('加载超时：' + Math.round(timeoutMs / 1000) + ' 秒内仍无响应'), true);
      }, timeoutMs);
      let p;
      try { p = Promise.resolve(loader()); } catch (e) { p = Promise.reject(e); }
      return p.then((value) => {
        if (token !== attempt) return { ok: true, value: value };
        clearTimers();
        const wasTimeout = done;
        done = true;
        if (!wasTimeout) removePanel();
        if (!wasTimeout && typeof o.emptyWhen === 'function') {
          let isEmpty = false;
          try { isEmpty = !!o.emptyWhen(value); } catch (e) { isEmpty = false; }
          if (isEmpty) {
            renderEmpty();
            return { ok: true, value: value, empty: true };
          }
        }
        if (typeof o.onReady === 'function') {
          try { o.onReady(value); } catch (e) { /* 回调失败不影响已渲染内容 */ }
        }
        return { ok: true, value: value };
      }, (err) => {
        if (token !== attempt) return { ok: false, error: err };
        if (done) return { ok: false, error: err };
        done = true;
        showError(err, false);
        return { ok: false, error: err };
      });
    }
    return run();
  }
  window.gmPageIn = gmPageIn;
  window.gmAnimIn = gmAnimIn;
  window.gmAnimOut = gmAnimOut;
  window.gmPageTransition = gmPageTransition;
  window.gmPrefetchGroup = gmPrefetchGroup;
  window.gmSkeleton = gmSkeleton;
  window.gmSkeletonHtml = gmSkeletonHtml;
  window.gmSkeletonClear = gmSkeletonClear;
  window.gmLoadingHtml = gmLoadingHtml;
  window.gmAsyncPanel = gmAsyncPanel;
  window.gmErrorPanel = gmErrorPanel;
  window.gmAsyncClearError = gmAsyncClearError;
})();
