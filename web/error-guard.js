'use strict';

/* 全局错误兜底：脚本异常 / 未处理 Promise / 常见资源错误 → 右下角错误卡。
   不依赖任何业务脚本，必须最先加载；即使页面样式没起来也能显示。 */
(function () {
  var MAX_CARDS = 3;
  var shown = 0;
  var lastKey = '';
  var lastAt = 0;

  function copy(text) {
    var s = String(text || '');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(s).catch(function () {});
        return;
      }
    } catch (e) { /* 退回 textarea */ }
    try {
      var ta = document.createElement('textarea');
      ta.value = s;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    } catch (e) { /* 复制失败不影响错误卡 */ }
  }

  function box() {
    var el = document.getElementById('gm-error-guard');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'gm-error-guard';
    el.setAttribute('role', 'alert');
    el.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;'
      + 'display:flex;flex-direction:column;gap:8px;max-width:min(420px,calc(100vw - 32px));'
      + 'font:13px/1.5 var(--font, system-ui, -apple-system, "Segoe UI", sans-serif);';
    document.body.appendChild(el);
    return el;
  }

  function show(title, detail) {
    if (!document.body) {
      setTimeout(function () { show(title, detail); }, 300);
      return;
    }
    // 只按错误文案去重：同一个异常从 click / keydown / unhandledrejection
    // 三个入口进来时栈不同，按「标题+栈」会比出三张一模一样的卡。
    var key = String(title);
    var now = Date.now();
    if (key === lastKey && now - lastAt < 10000) return;
    lastKey = key;
    lastAt = now;
    if (shown >= MAX_CARDS) return;
    shown += 1;

    var card = document.createElement('div');
    // 颜色走主题令牌，样式没加载时用 fallback 仍能看清
    card.style.cssText = 'background:var(--bg-elevated,#1f2430);color:var(--text,#f4f6fb);'
      + 'border:1px solid var(--border-strong,rgba(255,255,255,.16));'
      + 'border-radius:var(--radius-md,10px);box-shadow:var(--shadow-lg,0 10px 30px rgba(0,0,0,.35));'
      + 'padding:12px 14px;';

    var head = document.createElement('div');
    // 资源加载失败不是「界面异常」，标题分开写，避免吓到用户
    head.textContent = /^资源加载失败/.test(String(title || '')) ? '资源加载失败' : '界面出现异常';
    head.style.cssText = 'font-weight:600;margin-bottom:4px;';

    var msg = document.createElement('div');
    msg.textContent = String(title || '未知错误');
    msg.style.cssText = 'opacity:.9;word-break:break-word;';

    var pre = document.createElement('pre');
    pre.textContent = String(detail || '');
    pre.style.cssText = 'display:none;margin:8px 0 0;max-height:140px;overflow:auto;'
      + 'white-space:pre-wrap;font-size:11px;opacity:.75;';

    var row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:10px;';

    function button(label, fn) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.style.cssText = 'background:transparent;color:var(--accent,#c9d4ff);'
        + 'border:1px solid var(--accent-line,rgba(201,212,255,.35));'
        + 'border-radius:var(--radius-sm,6px);padding:4px 10px;cursor:pointer;font:inherit;';
      b.onclick = fn;
      row.appendChild(b);
    }

    button('复制信息', function () {
      copy('[界面异常] ' + title + '\n' + (detail || '') + '\n' + location.href + '\n' + navigator.userAgent);
    });
    button('详情', function () {
      pre.style.display = pre.style.display === 'none' ? 'block' : 'none';
    });
    button('重新加载', function () { location.reload(); });
    button('关闭', function () {
      card.remove();
      shown = Math.max(0, shown - 1);
    });

    card.appendChild(head);
    card.appendChild(msg);
    card.appendChild(pre);
    card.appendChild(row);
    box().appendChild(card);
  }

  function useful(message) {
    var s = String(message || '');
    if (!s) return false;
    if (/ResizeObserver loop/i.test(s)) return false;
    if (/AbortError|The operation was aborted/i.test(s)) return false;
    if (/^Script error\.?$/i.test(s)) return false;
    return true;
  }

  /* 资源加载失败（<script>/<link>/<img>/<iframe> 的 error 事件）没有 message，
     以前会被当成「脚本错误」弹一张没有详情的卡片。
     外部 CDN 是可降级的兜底（ECharts / Mermaid / Leaflet / KaTeX），失败属于预期内；
     只有本站静态资源失败才值得提示。 */
  function resourceError(e) {
    var t = e && e.target;
    if (!t || t === window || !t.tagName) return null;
    var tag = String(t.tagName).toUpperCase();
    if (['SCRIPT', 'LINK', 'IMG', 'IFRAME', 'VIDEO', 'AUDIO'].indexOf(tag) < 0) return null;
    return { tag: tag, url: String(t.src || t.href || '') };
  }

  window.addEventListener('error', function (e) {
    var res = resourceError(e);
    if (res) {
      try {
        var u = new URL(res.url, location.href);
        if (u.origin === location.origin) {
          show('资源加载失败：' + (u.pathname.split('/').pop() || res.tag.toLowerCase()), res.url);
        }
      } catch (err) { /* 无法解析 URL 就静默忽略 */ }
      return;
    }
    var message = (e && e.message) || '';
    if (!message) {
      // 没有 message 时用「文件:行:列」兜底，避免出现一张只有「脚本错误」四个字的空卡
      var where = e && e.filename
        ? (e.filename + ':' + (e.lineno || 0) + ':' + (e.colno || 0)) : '';
      if (!where) return;
      var detail = e && e.error && e.error.stack ? '\n' + e.error.stack : '';
      show('脚本错误', where + detail);
      return;
    }
    if (!useful(message)) return;
    var err = e && e.error;
    show(String(message).slice(0, 300), err && err.stack ? String(err.stack) : '');
  }, true);

  window.addEventListener('unhandledrejection', function (e) {
    var reason = e && e.reason;
    var message = reason && reason.message ? reason.message : String(reason || '未处理的 Promise 异常');
    if (!useful(message)) return;
    show('未处理的异步异常：' + String(message).slice(0, 280),
      reason && reason.stack ? String(reason.stack) : '');
  });

  window.gmErrorGuard = {
    report: function (err, context) {
      var message = err && err.message ? err.message : String(err || '未知错误');
      show(String(context || '操作失败') + '：' + message,
        err && err.stack ? String(err.stack) : '');
    },
  };
})();
