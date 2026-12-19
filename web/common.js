/* 桌面端与手机端共用的小工具（极简，不依赖页面状态） */
(function (global) {
  'use strict';
  global.$ = (s) => document.querySelector(s)
    || (typeof global.__gmDetachedEl === 'function' ? global.__gmDetachedEl(s) : null);
  global.$$ = (s) => Array.from(document.querySelectorAll(s));
  global.escapeHtml = function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  };
})(typeof window !== 'undefined' ? window : globalThis);
