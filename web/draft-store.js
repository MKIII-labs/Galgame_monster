'use strict';
/* ============================================================
   统一草稿存储与离开保护（UX-11）
   ------------------------------------------------------------
   - 按「模块 + 对象 id」保存表单草稿（localStorage，7 天过期，带时间戳）；
   - 恢复前展示时间戳与字段摘要，由用户选择恢复 / 丢弃；
   - 表单挂载 gmDraftStore.bind({ module, id, root }) 后自动监听输入写草稿；
   - 有未保存草稿时刷新 / 关闭窗口触发 beforeunload 保护；
   - 设置页草稿、工作台 / 日程 / 工作流 / 技能 / 代理均落到这里。
   ============================================================ */
(function () {
  const PREFIX = 'gm.draft.v2.';
  const MAX_AGE = 7 * 24 * 3600 * 1000;
  const dirtyHandles = new Set();

  function keyOf(module, id) { return PREFIX + String(module || '') + '.' + String(id == null ? '' : id); }
  function fmtTime(ts) {
    const d = new Date(Number(ts) || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function readRaw(k) {
    try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; }
  }
  function save(module, id, data) {
    if (!module) return null;
    const rec = { at: Date.now(), data: data };
    try { localStorage.setItem(keyOf(module, id), JSON.stringify(rec)); } catch (e) { return null; }
    return rec;
  }
  function load(module, id) {
    const k = keyOf(module, id);
    const rec = readRaw(k);
    if (!rec || typeof rec !== 'object' || !('data' in rec)) return null;
    if (rec.at && Date.now() - Number(rec.at) > MAX_AGE) {
      try { localStorage.removeItem(k); } catch (e) { /* 忽略 */ }
      return null;
    }
    return rec;
  }
  function remove(module, id) {
    try { localStorage.removeItem(keyOf(module, id)); } catch (e) { /* 忽略 */ }
  }
  function list(module) {
    const out = [];
    const pre = PREFIX + String(module || '') + '.';
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (!k || k.indexOf(pre) !== 0) continue;
        const id = k.slice(pre.length);
        const rec = load(module, id);
        if (rec) out.push({ id: id, at: rec.at, data: rec.data });
      }
    } catch (e) { /* 隐私模式 */ }
    return out.sort((a, b) => (b.at || 0) - (a.at || 0));
  }
  function prune() {
    try {
      const dead = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (!k || k.indexOf(PREFIX) !== 0) continue;
        const rec = readRaw(k);
        if (!rec || (rec.at && Date.now() - Number(rec.at) > MAX_AGE)) dead.push(k);
      }
      dead.forEach((k) => { try { localStorage.removeItem(k); } catch (e) { /* 忽略 */ } });
    } catch (e) { /* 隐私模式 */ }
  }
  function summarize(data, max) {
    const parts = [];
    Object.keys(data || {}).forEach((k) => {
      const v = data[k];
      let s = '';
      if (typeof v === 'boolean') s = v ? '是' : '';
      else s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
      if (s) parts.push(s.slice(0, 26));
    });
    let out = parts.join(' ｜ ');
    const lim = Number(max) > 0 ? Number(max) : 160;
    if (out.length > lim) out = out.slice(0, lim - 1) + '…';
    return out;
  }
  /* 发现草稿：展示时间戳 + 摘要，用户选择恢复 / 丢弃。恢复返回草稿数据，丢弃返回 null。 */
  async function askRestore(module, id, opts) {
    const o = opts || {};
    const rec = load(module, id);
    if (!rec) return null;
    let summary = '';
    try { summary = typeof o.summary === 'function' ? String(o.summary(rec.data) || '') : summarize(rec.data); } catch (e) { summary = ''; }
    const detail = '上次保存：' + fmtTime(rec.at) + (summary ? ('\n草稿摘要：' + summary) : '');
    let ok = false;
    if (window.gmDialog && typeof window.gmDialog.confirm === 'function') {
      ok = await window.gmDialog.confirm({
        title: o.title || '发现未保存的草稿',
        message: '这个表单上次填写后没有保存，是否恢复草稿内容？',
        detail: detail,
        okText: '恢复草稿',
        cancelText: '丢弃草稿',
      });
    }
    remove(module, id);
    return ok ? rec.data : null;
  }
  function formFields(root) {
    if (!root) return [];
    return Array.from(root.querySelectorAll('input[id], select[id], textarea[id]')).filter((el) => {
      const t = (el.type || '').toLowerCase();
      return t !== 'range' && t !== 'file' && t !== 'button' && t !== 'submit' && !el.disabled;
    });
  }
  function collectForm(root) {
    const out = {};
    formFields(root).forEach((el) => {
      const t = (el.type || '').toLowerCase();
      if (t === 'checkbox' || t === 'radio') out[el.id] = !!el.checked;
      else out[el.id] = String(el.value == null ? '' : el.value);
    });
    return out;
  }
  function applyForm(root, data) {
    if (!root || !data) return 0;
    let changed = 0;
    formFields(root).forEach((el) => {
      if (!Object.prototype.hasOwnProperty.call(data, el.id)) return;
      const v = data[el.id];
      const t = (el.type || '').toLowerCase();
      if (t === 'checkbox' || t === 'radio') el.checked = !!v;
      else el.value = String(v == null ? '' : v);
      changed += 1;
      try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { /* 老浏览器 */ }
    });
    return changed;
  }
  function sameData(a, b) {
    try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; }
  }
  /* 表单绑定：自动写草稿 / 清理草稿 / 离开保护 / 恢复草稿。
     opts: { module, id, root, summary(data), debounceMs, onRestore(data), initial(data) } */
  function bind(opts) {
    const o = opts || {};
    if (!o.module || !o.root) {
      return { snapshot: () => ({}), isDirty: () => false, saveNow: () => false, clear() {}, discard() {}, checkRestore: async () => null };
    }
    const base = o.initial ? o.initial(collectForm(o.root)) : collectForm(o.root);
    let timer = 0;
    const handle = {
      snapshot: () => collectForm(o.root),
      isDirty: () => !sameData(collectForm(o.root), base),
      saveNow() {
        clearTimeout(timer);
        timer = 0;
        const cur = collectForm(o.root);
        if (sameData(cur, base)) {
          remove(o.module, o.id);
          dirtyHandles.delete(handle);
          return false;
        }
        save(o.module, o.id, cur);
        dirtyHandles.add(handle);
        return true;
      },
      clear() {
        clearTimeout(timer);
        timer = 0;
        dirtyHandles.delete(handle);
        remove(o.module, o.id);
      },
      discard() { handle.clear(); },
      async checkRestore(extra) {
        const rec = load(o.module, o.id);
        if (!rec) return null;
        const data = await askRestore(o.module, o.id, {
          title: (extra && extra.title) || '发现未保存的草稿',
          summary: o.summary,
        });
        if (!data) return null;
        applyForm(o.root, data);
        handle.saveNow();
        if (typeof o.onRestore === 'function') {
          try { o.onRestore(data); } catch (e) { /* 忽略 */ }
        }
        return data;
      },
    };
    const onInput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { handle.saveNow(); }, Number(o.debounceMs) > 0 ? Number(o.debounceMs) : 500);
    };
    o.root.addEventListener('input', onInput);
    o.root.addEventListener('change', onInput);
    handle._detach = () => {
      clearTimeout(timer);
      timer = 0;
      o.root.removeEventListener('input', onInput);
      o.root.removeEventListener('change', onInput);
      dirtyHandles.delete(handle);
    };
    return handle;
  }
  // 有未保存草稿时刷新 / 关窗提醒（单例监听）
  window.addEventListener('beforeunload', (e) => {
    let any = false;
    dirtyHandles.forEach((h) => { if (h.isDirty()) any = true; });
    if (!any) return;
    e.preventDefault();
    e.returnValue = '';
  });
  prune();
  window.gmDraftStore = {
    save: save, load: load, remove: remove, list: list, prune: prune,
    askRestore: askRestore, bind: bind, summarize: summarize, fmtTime: fmtTime,
    activeDirty: () => Array.from(dirtyHandles).filter((h) => h.isDirty()).length,
  };
})();
