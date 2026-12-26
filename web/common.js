/* 桌面端与手机端共用的小工具（极简，不依赖页面状态） */
(function (global) {
  'use strict';
  global.$ = (s) => document.querySelector(s)
    || (typeof global.__gmDetachedEl === 'function' ? global.__gmDetachedEl(s) : null);
  global.$$ = (s) => Array.from(document.querySelectorAll(s));
  global.escapeHtml = function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  };
  /* ---------------- 鉴权 ---------------- */
  // 桌面端 index.html 注入 window.__TOKEN__；手机端走加密网关，不依赖这里。
  global.authToken = function authToken() {
    return (typeof global.__TOKEN__ === 'string' && global.__TOKEN__) || '';
  };
  global.authHeaders = function authHeaders(extra) {
    const out = Object.assign({}, extra || {});
    const token = global.authToken();
    if (token) out['X-Auth-Token'] = token;
    return out;
  };
  /** POST JSON 到后端：优先走 core.js 的 api()（统一错误提示），未加载时退回 fetch。 */
  global.apiJson = function apiJson(path, body) {
    if (typeof global.api === 'function') return global.api(path, body);
    return fetch(path, {
      method: 'POST', headers: global.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body || {}),
    }).then((r) => r.json());
  };
  /** 读取 JSON 本地偏好：缺失 / 损坏时回落 fallback。 */
  global.prefsGet = function prefsGet(key, fallback) {
    try {
      const raw = global.localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch (e) { return fallback; }
  };
  /** 写入 JSON 本地偏好；失败返回 false。 */
  global.prefsSet = function prefsSet(key, value) {
    try { global.localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (e) { return false; }
  };
  /* ---------------- SSE ---------------- */
  /** 把一段 SSE 文本切成事件对象；返回 { rest, events }。final=true 时不保留半帧。 */
  global.sseSplit = function sseSplit(text, final) {
    const s = String(text || '').replace(/\r\n/g, '\n');
    const parts = s.split('\n\n');
    const rest = final ? '' : (parts.pop() || '');
    const events = [];
    for (const frame of parts) {
      let data = '';
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue;             // 忽略 ": ping" 注释帧
        data += (data ? '\n' : '') + line.slice(5).replace(/^\s/, '');
      }
      if (!data) continue;
      try { events.push(JSON.parse(data)); } catch (e) { /* 坏帧忽略，与旧实现一致 */ }
    }
    return { rest, events };
  };
  /* 流式读取 fetch 响应里的 SSE `data:` 事件。
     opts: { signal, shouldStop() -> bool, onReader(reader) }
     回调返回 false 可主动停止并断开 reader。 */
  global.readSSE = async function readSSE(res, onEvent, opts) {
    opts = opts || {};
    if (!res || !res.body || typeof res.body.getReader !== 'function') throw new Error('响应不支持流式读取');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let cancelled = false;
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      try {
        // 底层流已因 abort / 网络错误进入 errored 状态时，reader.cancel() 会返回
        // 一个 rejected Promise（AbortError）；不接住会冒成全局 unhandledrejection。
        const p = reader.cancel();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (e) { /* 已关闭 */ }
    };
    const onAbort = () => cancel();
    if (opts.signal) {
      if (opts.signal.aborted) { cancel(); return; }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    if (typeof opts.onReader === 'function') opts.onReader(reader, cancel);
    let ended = false;
    try {
      for (;;) {
        if (typeof opts.shouldStop === 'function' && opts.shouldStop()) { cancel(); break; }
        const { done, value } = await reader.read();
        if (done) { ended = true; break; }
        buf += dec.decode(value, { stream: true });
        const parsed = global.sseSplit(buf, false);
        buf = parsed.rest;
        for (const obj of parsed.events) {
          if (typeof opts.shouldStop === 'function' && opts.shouldStop()) { cancel(); return; }
          if (onEvent(obj) === false) { cancel(); return; }
        }
      }
    } finally {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      // 回调抛错等异常路径也要主动断开底层流，不能只 releaseLock 把连接晾着
      if (!ended) cancel();
      try { reader.releaseLock(); } catch (e) { /* 忽略 */ }
    }
  };
  /* ---------------- 下载 / 复制 ---------------- */
  /** 触发浏览器下载一个 Blob URL，并延迟回收。 */
  global.saveBlobUrl = function saveBlobUrl(url, filename) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ } }, 4000);
  };
  global.downloadBlob = function downloadBlob(blob, filename) {
    if (!blob) return false;
    global.saveBlobUrl(URL.createObjectURL(blob), filename);
    return true;
  };
  global.downloadText = function downloadText(text, filename, mime) {
    const blob = new Blob([String(text == null ? '' : text)], { type: mime || 'text/plain;charset=utf-8' });
    return global.downloadBlob(blob, filename);
  };
  /** 复制文本：优先 Clipboard API，被拒时退回 execCommand。返回 Promise<boolean>。 */
  global.copyText = function copyText(text) {
    const t = String(text == null ? '' : text);
    if (!t) return Promise.resolve(false);
    const legacy = () => new Promise((resolve) => {
      let ok = false;
      try {
        const ta = document.createElement('textarea');
        ta.value = t;
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch (e) { ok = false; }
      resolve(ok);
    });
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(t).then(() => true, legacy);
    }
    return legacy();
  };
  /** 复制文本并给出提示（成功 toast / 失败 toast 或 prompt）。返回 Promise<boolean>。
      opts: { okMsg, okType, failMsg, failMode: 'toast' | 'prompt' | 'silent', promptMsg } */
  global.copyTextNotice = function copyTextNotice(text, opts) {
    const t = String(text == null ? '' : text);
    const o = opts || {};
    const toast = (msg, type) => { if (typeof global.toast === 'function') global.toast(msg, type); };
    if (!t) return Promise.resolve(false);
    const failed = () => {
      if (o.failMode === 'prompt' && typeof global.prompt === 'function') global.prompt(o.promptMsg || '复制以下内容：', t);
      else if (o.failMode !== 'silent') toast(o.failMsg || '复制失败', 'error');
      return false;
    };
    if (typeof global.copyText !== 'function') return Promise.resolve(failed());
    return global.copyText(t).then((ok) => {
      if (ok) toast(o.okMsg || '已复制', o.okType);
      else failed();
      return !!ok;
    }, () => failed());
  };
  /** 调用可选全局钩子：不存在或抛错都不影响主流程。 */
  global.gmCallHook = function gmCallHook(name, ...args) {
    const fn = global[name];
    if (typeof fn !== 'function') return undefined;
    try { return fn.apply(global, args); } catch (e) { /* 钩子失败不影响主流程 */ }
  };
  /** 把最新过程组节点挂到消息行（历史 / 实时 / 流式重建共用）。 */
  global.gmAttachFlowRefs = function (row, view) {
    const flows = view.flows || [];
    row._flows = flows;
    const lastFlow = flows.length ? flows[flows.length - 1] : null;
    row._flowWrap = lastFlow ? lastFlow.wrap : null;
    row._flow = lastFlow ? lastFlow.body : null;
    row._flowHead = lastFlow ? lastFlow.wrap.querySelector('.process-fold-head') : null;
    row._flowLabel = lastFlow ? lastFlow.wrap.querySelector('.process-fold-title') : null;
    row._flowMeta = lastFlow ? lastFlow.wrap.querySelector('.process-fold-meta') : null;
    row._flowTime = null;
    row._flowCaret = lastFlow ? lastFlow.wrap.querySelector('.process-fold-caret') : null;
  };
})(typeof window !== 'undefined' ? window : globalThis);
