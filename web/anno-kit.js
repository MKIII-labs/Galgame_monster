'use strict';

/* 批注共享层：
   笔记 / 阅读器 / IDE 共用一套客户端路由适配与展示小工具（锚点模型各自保留）。
   后端均落到 domain/anno.ts 的统一 annotations 表。 */
(function (global) {
  const ROUTES = {
    note: {
      list: '/api/notes/anno/list',
      save: '/api/notes/anno/save',
      remove: '/api/notes/anno/delete',
    },
    // 阅读器列表随 /api/reader/open 一起返回，这里只提供写/删
    reader: {
      save: '/api/reader/anno/save',
      remove: '/api/reader/anno/delete',
    },
    doc: {
      list: '/api/anno/list',
      save: '/api/anno/save',
      remove: '/api/anno/delete',
    },
  };

  function call(path, body) {
    if (typeof global.api === 'function') return global.api(path, body);
    return fetch(path, {
      method: 'POST',
      headers: typeof global.authHeaders === 'function'
        ? global.authHeaders({ 'Content-Type': 'application/json' })
        : { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then((r) => r.json());
  }

  function op(scope, name, payload) {
    const routes = ROUTES[scope];
    if (!routes || !routes[name]) {
      return Promise.reject(new Error('不支持的批注操作：' + scope + '.' + name));
    }
    return call(routes[name], payload);
  }

  global.AnnoKit = {
    scope(scope) { return ROUTES[scope] || null; },
    list(scope, payload) { return op(scope, 'list', payload); },
    save(scope, payload) { return op(scope, 'save', payload); },
    remove(scope, payload) { return op(scope, 'remove', payload); },

    kindLabel(a) {
      if (a && a.kind === 'qa') return '问答';
      if (a && a.kind === 'excerpt') return '摘录';
      if (a && a.kind === 'highlight') return '高亮';
      return '批注';
    },

    bodyHtml(text) {
      const s = String(text == null ? '' : text);
      if (typeof global.safeRenderMarkdown === 'function') return global.safeRenderMarkdown(s);
      return typeof global.escapeHtml === 'function' ? global.escapeHtml(s) : s;
    },

    quoteHtml(quote, max) {
      const raw = String(quote == null ? '' : quote);
      const s = (max && max > 0) ? raw.slice(0, max) : raw;
      const esc = typeof global.escapeHtml === 'function' ? global.escapeHtml : (x) => String(x);
      return '“' + esc(s) + '”';
    },

    confirmDelete(message) {
      const msg = message || '删除这条批注？';
      if (typeof global.appConfirm === 'function') {
        return global.appConfirm(msg, { danger: true });
      }
      return Promise.resolve(global.confirm ? global.confirm(msg) : true);
    },

    copy(text, okMsg) {
      const t = String(text == null ? '' : text);
      if (!t) return Promise.resolve(false);
      const toast = (m, k) => {
        if (typeof global.toast === 'function') global.toast(m, k);
      };
      if (typeof global.copyText !== 'function') return Promise.resolve(false);
      return global.copyText(t).then((ok) => {
        if (ok) toast(okMsg || '已复制', 'ok');
        else toast('复制失败', 'error');
        return ok;
      });
    },
  };
})(typeof window !== 'undefined' ? window : globalThis);
