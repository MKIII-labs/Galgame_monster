'use strict';
/* ============================================================
   前端 ReviewStore（Phase 2B）
   - 审阅队列 / hunk 处置 / 已处理 token / 偏好 的单一状态源；
   - 订阅式刷新（替换散落的手工刷新）；持久化 v2（gm.ide.review.v2），
     首次从 workspace v1 迁移；v1 快照仍由 ide-workspace 写入以支持回滚；
   - 动作统一走服务端 ReviewService（/api/changes/*），失败或开关关闭时
     自动回退旧 /api/agent/*、/api/sandbox/revert_hunks；
   - 通过 state 属性桥接保持旧调用点（state.ideReview / ideReviewPending /
     ideReviewIdx / ideSettledTokens）继续可用。
   ============================================================ */
(function () {
  const K = window.GMIDE = window.GMIDE || {};
  const V2_KEY = 'gm.ide.review.v2';
  const VERSION = 2;
  const DEFAULT_PREFS = { side: 'auto', ignoreWhitespace: false, context: 3, expand: 0 };

  /* 开关：默认开启；服务器 <env>_V2=0 或 localStorage gm.flags 可关闭（回滚用）。 */
  const localFlags = (function () {
    try {
      const raw = localStorage.getItem('gm.flags');
      if (!raw) return {};
      const o = JSON.parse(raw);
      return o && typeof o === 'object' ? o : {};
    } catch (e) { return {}; }
  })();
  const flags = Object.assign({ diffViewerV2: true, reviewStoreV2: true, changeStoreV2: true }, K.flags || {});
  const flagKeys = ['diffViewerV2', 'reviewStoreV2', 'changeStoreV2'];
  flagKeys.forEach((k) => { if (Object.prototype.hasOwnProperty.call(localFlags, k)) flags[k] = !!localFlags[k]; });
  K.flags = flags;
  if (typeof api === 'function') {
    try {
      api('/api/changes/flags', null, { method: 'GET' }).then((r) => {
        if (!r || !r.ok) return;
        flagKeys.forEach((k) => {
          if (Object.prototype.hasOwnProperty.call(localFlags, k)) return;
          if (typeof r[k] === 'boolean') flags[k] = r[k];
        });
      }).catch(() => {});
    } catch (e) { /* 老服务端没有该接口时保持默认开启，失败自动回退旧接口 */ }
  }

  const RS = {
    items: [], pending: [], settled: {}, idx: 0,
    prefs: Object.assign({}, DEFAULT_PREFS),
    busy: {}, restored: false, migratedFromV1: false,
  };
  const subs = new Set();
  let saveTimer = 0;

  function currentSid() {
    return (typeof state !== 'undefined' && state && state.sessions && state.sessions.current) || '';
  }
  function newOpId(prefix) {
    return (prefix || 'op') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }
  function sanSettled(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    Object.keys(raw).slice(0, 200).forEach((k) => {
      if (raw[k] === 'accepted' || raw[k] === 'undone') out[k] = raw[k];
    });
    return out;
  }
  function normItem(x) {
    if (!x || typeof x !== 'object' || typeof x.path !== 'string' || !x.path) return null;
    const tokens = Array.isArray(x.tokens) ? x.tokens.filter((t) => typeof t === 'string' && t).slice(0, 40) : [];
    if (!tokens.length) return null;
    const out = {
      path: x.path,
      tokens: tokens,
      baseToken: typeof x.baseToken === 'string' && x.baseToken ? x.baseToken : tokens[0],
      name: typeof x.name === 'string' ? x.name : 'edit_file',
      sid: typeof x.sid === 'string' ? x.sid : '',
      adds: Number(x.adds) || 0,
      dels: Number(x.dels) || 0,
    };
    if (x.changeId) out.changeId = String(x.changeId);
    if (x.fileId) out.fileId = String(x.fileId);
    if (x.version != null && Number.isFinite(Number(x.version))) out.version = Number(x.version);
    if (typeof x.diskSha === 'string') out.diskSha = x.diskSha;
    if (typeof x.newSha === 'string') out.newSha = x.newSha;
    if (typeof x.op === 'string') out.op = x.op;
    if (typeof x.renderMode === 'string') out.renderMode = x.renderMode;
    if (x.expired) out.expired = true;
    if (x.kept && typeof x.kept === 'object') out.kept = Object.assign({}, x.kept);
    return out;
  }
  function itemKey(it) {
    return String((it && (it.sid || '')) + '|' + (it && it.path) + '|' + (it && (it.baseToken || (it.tokens || [])[0])));
  }
  function serialize() {
    return {
      version: VERSION,
      items: RS.items.map(normItem).filter(Boolean),
      pending: RS.pending.map(normItem).filter(Boolean),
      settled: sanSettled(RS.settled),
      idx: RS.idx,
      prefs: Object.assign({}, RS.prefs),
      migrated_from_v1: !!RS.migratedFromV1,
      saved_at: Date.now(),
    };
  }
  function persistNow() {
    try { localStorage.setItem(V2_KEY, JSON.stringify(serialize())); } catch (e) { /* 存储满/禁用时忽略 */ }
  }
  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = 0; persistNow(); }, 120);
  }
  function migrateV1(rv) {
    const items = ((rv && rv.items) || []).map(normItem).filter(Boolean).slice(-40);
    const pending = ((rv && rv.pending) || []).map(normItem).filter(Boolean).slice(-40);
    const byKey = {};
    items.forEach((it) => { byKey[itemKey(it)] = it; });
    // v1 快照里 pending 与 items 是同一对象的两次拷贝：恢复成同一引用，避免队列重复
    const linkedPending = pending.map((it) => byKey[itemKey(it)] || it);
    return {
      version: VERSION,
      items: items,
      pending: linkedPending,
      settled: sanSettled(rv && rv.settled),
      idx: Number(rv && rv.idx) || 0,
      prefs: Object.assign({}, DEFAULT_PREFS),
      migrated_from_v1: true,
    };
  }
  function loadStored() {
    try {
      const raw = localStorage.getItem(V2_KEY);
      if (raw) {
        const o = JSON.parse(raw);
        if (o && o.version === VERSION) return o;
        if (o && o.version === 1) return migrateV1(o);
      }
    } catch (e) { /* 损坏回退 v1/空 */ }
    try {
      const ws = (K.workspace && typeof K.workspace.get === 'function') ? K.workspace.get() : null;
      const rv = ws && ws.review;
      if (rv && ((rv.items || []).length || (rv.pending || []).length || Object.keys(rv.settled || {}).length)) {
        return migrateV1(rv);
      }
    } catch (e) { /* ignore */ }
    return null;
  }
  function restoreFromStorage() {
    if (RS.items.length || RS.pending.length) return false;
    const data = loadStored();
    if (!data) { RS.restored = true; return false; }
    const items = (data.items || []).map(normItem).filter(Boolean).slice(-40);
    const pendingRaw = (data.pending || []).map(normItem).filter(Boolean).slice(-40);
    const byKey = {};
    items.forEach((it) => { byKey[itemKey(it)] = it; });
    RS.items = items;
    RS.pending = pendingRaw.map((it) => byKey[itemKey(it)] || it);
    RS.settled = sanSettled(data.settled);
    RS.idx = Math.max(0, Math.min(RS.items.length ? RS.items.length - 1 : 0, Number(data.idx) || 0));
    if (data.prefs && typeof data.prefs === 'object') {
      RS.prefs = Object.assign({}, DEFAULT_PREFS, data.prefs);
    }
    RS.restored = true;
    RS.migratedFromV1 = !!data.migrated_from_v1;
    if (data.migrated_from_v1) persistNow();
    emit('restore');
    return RS.items.length + RS.pending.length > 0;
  }

  function emit(reason, detail) {
    scheduleSave();
    for (const fn of Array.from(subs)) {
      try { fn({ reason: reason || 'change', detail: detail || null }); } catch (e) { /* 订阅者异常不影响其余 */ }
    }
  }

  /* ---------------- state 属性桥接（旧代码读写同一份数据） ---------------- */
  function installBridge() {
    if (typeof state === 'undefined' || !state) return;
    const def = (prop, get, set) => {
      try {
        Object.defineProperty(state, prop, { configurable: true, enumerable: true, get: get, set: set });
      } catch (e) { /* 不可重定义时退回旧行为 */ }
    };
    def('ideReview', () => RS.items, (v) => {
      RS.items = Array.isArray(v) ? v : [];
      emit('replace-items');
    });
    def('ideReviewPending', () => RS.pending, (v) => {
      RS.pending = Array.isArray(v) ? v : [];
      emit('replace-pending');
    });
    def('ideReviewIdx', () => RS.idx, (v) => {
      RS.idx = Math.max(0, Math.trunc(Number(v) || 0));
    });
    def('ideSettledTokens', () => RS.settled, (v) => {
      const next = (v && typeof v === 'object') ? v : {};
      Object.keys(RS.settled).forEach((k) => { if (!Object.prototype.hasOwnProperty.call(next, k)) delete RS.settled[k]; });
      Object.keys(next).forEach((k) => { RS.settled[k] = next[k]; });
    });
  }
  installBridge();

  /* ---------------- 错误 / 回退辅助 ---------------- */
  function errInfo(e) {
    const body = e && e.body && typeof e.body === 'object' ? e.body : null;
    return {
      message: (e && e.message) || String(e),
      code: String((e && e.code) || (body && body.code) || ''),
      status: Number((e && e.status) || 0),
      body: body,
    };
  }
  function fallbackable(code, status) {
    if (!flags.reviewStoreV2) return true;
    if (code === 'REVIEW_V2_DISABLED' || code === 'CHANGE_NOT_FOUND' || code === 'NOT_FOUND') return true;
    return status === 404;
  }
  function applyDiffMeta(item, doc) {
    if (!item || !doc) return;
    if (doc.change_id) item.changeId = String(doc.change_id);
    if (doc.file_id) item.fileId = String(doc.file_id);
    if (doc.version != null && Number.isFinite(Number(doc.version))) item.version = Number(doc.version);
    if (typeof doc.disk_sha === 'string') item.diskSha = doc.disk_sha;
    if (typeof doc.new_sha === 'string') item.newSha = doc.new_sha;
    if (typeof doc.op === 'string') item.op = doc.op;
    if (typeof doc.render_mode === 'string') item.renderMode = doc.render_mode;
    if (doc.stats && typeof doc.stats === 'object') {
      item.adds = Number(doc.stats.adds) || 0;
      item.dels = Number(doc.stats.dels) || 0;
    }
  }

  /* ---------------- 服务端动作（带旧接口回退） ---------------- */
  async function settleItem(item, action, opts) {
    const o = opts || {};
    if (!item) return { ok: false, error: '没有待处理的改动', code: '' };
    const sid = item.sid || currentSid();
    const tokens = (item.tokens || []).slice();
    const act = action === 'accept' ? 'accept' : 'reject';
    if (flags.reviewStoreV2 && (tokens.length || item.changeId)) {
      try {
        const payload = { session_id: sid, action: act, tokens: tokens, op_id: newOpId('settle') };
        if (item.changeId) payload.change_id = item.changeId;
        if (item.changeId && item.version != null && Number.isFinite(Number(item.version))) {
          payload.expected_version = Number(item.version);
        }
        if (act === 'reject' && item.diskSha) payload.expected_sha = item.diskSha;
        const r = await api('/api/changes/settle', payload);
        if (r && r.ok) return { ok: true, result: r, via: 'v2' };
        const info = { message: (r && r.error) || ((act === 'accept' ? '接受' : '拒绝') + '失败'), code: (r && r.code) || '', failed: r && r.failed };
        if (!fallbackable(info.code, 0)) return { ok: false, error: info.message, code: info.code, failed: info.failed };
      } catch (e) {
        const info = errInfo(e);
        if (!fallbackable(info.code, info.status)) return { ok: false, error: info.message, code: info.code, status: info.status, failed: info.body && info.body.failed };
      }
    }
    try {
      const r = await api(act === 'accept' ? '/api/agent/accept' : '/api/agent/undo', { session_id: sid, tokens: tokens });
      if (r && r.ok) return { ok: true, result: r, via: 'legacy' };
      return { ok: false, error: (r && r.error) || ((act === 'accept' ? '接受' : '拒绝') + '失败：快照可能已过期'), code: (r && r.code) || '', failed: r && r.failed };
    } catch (e) {
      const info = errInfo(e);
      return { ok: false, error: info.message || ((act === 'accept' ? '接受' : '拒绝') + '失败'), code: info.code, status: info.status };
    }
  }

  async function settleBatch(items, action, opts) {
    const o = opts || {};
    const list = (items || []).filter(Boolean);
    const sid = currentSid();
    const tokens = [];
    list.forEach((it) => {
      if (it.expired) return;
      (it.tokens || []).forEach((t) => { if (!RS.settled[t] && tokens.indexOf(t) < 0) tokens.push(t); });
    });
    if (!tokens.length) return { ok: false, error: '没有可处理的改动', empty: true, code: '' };
    const act = action === 'accept' ? 'accept' : 'reject';
    if (flags.reviewStoreV2) {
      try {
        const payload = { session_id: sid, action: act, tokens: tokens, op_id: newOpId('batch') };
        // 已解析过 changeId/version 的条目带上乐观锁；未解析的交给服务端按 token 预检
        const versions = {};
        let vk = 0;
        list.forEach((it) => {
          if (it.changeId && it.version != null && Number.isFinite(Number(it.version))) {
            versions[it.changeId] = Number(it.version);
            vk += 1;
          }
        });
        if (vk) payload.expected_versions = versions;
        const r = await api('/api/changes/settle', payload);
        if (r && r.ok) return { ok: true, result: r, via: 'v2', tokens: tokens };
        const info = { message: (r && r.error) || ((act === 'accept' ? '全部接受' : '全部拒绝') + '失败'), code: (r && r.code) || '', failed: r && r.failed };
        if (!fallbackable(info.code, 0)) return { ok: false, error: info.message, code: info.code, failed: info.failed };
      } catch (e) {
        const info = errInfo(e);
        if (!fallbackable(info.code, info.status)) {
          return { ok: false, error: info.message, code: info.code, status: info.status, failed: info.body && info.body.failed };
        }
      }
    }
    try {
      const r = await api(act === 'accept' ? '/api/agent/accept' : '/api/agent/undo', { session_id: sid, tokens: tokens });
      if (r && r.ok) return { ok: true, result: r, via: 'legacy', tokens: tokens };
      return { ok: false, error: (r && r.error) || ((act === 'accept' ? '全部接受' : '全部拒绝') + '失败：部分快照已过期'), code: (r && r.code) || '', failed: r && r.failed };
    } catch (e) {
      const info = errInfo(e);
      return { ok: false, error: info.message || ((act === 'accept' ? '全部接受' : '全部拒绝') + '失败'), code: info.code, status: info.status };
    }
  }

  async function acceptHunk(item, hi, opts) {
    const o = opts || {};
    if (!item) return { ok: false, error: '没有待处理的改动' };
    item.kept = item.kept || {};
    if (flags.reviewStoreV2 && item.changeId && item.fileId) {
      try {
        const r = await api('/api/changes/hunks', {
          session_id: item.sid || currentSid(), change_id: item.changeId, file_id: item.fileId,
          hunks: [hi], action: 'accept', version: item.version,
          context: o.context, ignore_whitespace: !!RS.prefs.ignoreWhitespace, op_id: newOpId('hunk-acc'),
        });
        if (r && r.ok) {
          item.kept[hi] = true;
          if (r.version != null && Number.isFinite(Number(r.version))) item.version = Number(r.version);
          emit('hunk-accept', { item: item, hi: hi });
          return { ok: true, result: r, via: 'v2' };
        }
        if (!fallbackable(r && r.code, 0)) return { ok: false, error: (r && r.error) || '接受这一段失败', code: (r && r.code) || '', failed: r && r.failed };
      } catch (e) {
        const info = errInfo(e);
        if (!fallbackable(info.code, info.status)) return { ok: false, error: info.message, code: info.code, status: info.status };
      }
    }
    item.kept[hi] = true;
    emit('hunk-accept', { item: item, hi: hi });
    return { ok: true, via: 'local' };
  }

  async function rejectHunk(item, hi, opts) {
    const o = opts || {};
    if (!item) return { ok: false, error: '没有待处理的改动' };
    const sid = item.sid || currentSid();
    if (flags.reviewStoreV2 && item.changeId && item.fileId) {
      try {
        const payload = {
          session_id: sid, change_id: item.changeId, file_id: item.fileId,
          hunks: [hi], action: 'reject', context: o.context,
          ignore_whitespace: !!RS.prefs.ignoreWhitespace, op_id: newOpId('hunk-rej'),
        };
        if (item.diskSha) payload.expected_sha = item.diskSha;
        if (item.version != null && Number.isFinite(Number(item.version))) payload.version = Number(item.version);
        const r = await api('/api/changes/hunks', payload);
        if (r && r.ok) {
          item.kept = {};
          if (r.version != null && Number.isFinite(Number(r.version))) item.version = Number(r.version);
          if (typeof r.disk_sha === 'string') item.diskSha = r.disk_sha;
          if (typeof r.new_sha === 'string') item.newSha = r.new_sha;
          emit('hunk-reject', { item: item, hi: hi });
          return { ok: true, result: r, via: 'v2' };
        }
        if (!fallbackable(r && r.code, 0)) return { ok: false, error: (r && r.error) || '拒绝这一段失败', code: (r && r.code) || '', failed: r && r.failed };
      } catch (e) {
        const info = errInfo(e);
        if (!fallbackable(info.code, info.status)) return { ok: false, error: info.message, code: info.code, status: info.status };
      }
    }
    try {
      const r = await api('/api/sandbox/revert_hunks', {
        session_id: sid, undo: item.baseToken, path: item.path, hunks: [hi],
        context: o.context, sha: item.newSha || '',
      });
      if (r && r.ok) {
        item.kept = {};
        emit('hunk-reject', { item: item, hi: hi });
        return { ok: true, result: r, via: 'legacy' };
      }
      return { ok: false, error: (r && r.error) || '拒绝这一段失败', code: (r && r.code) || '' };
    } catch (e) {
      const info = errInfo(e);
      return { ok: false, error: info.message || '拒绝这一段失败', code: info.code, status: info.status };
    }
  }

  async function ackExpired(item) {
    if (!item) return { ok: true };
    if (flags.reviewStoreV2 && (item.changeId || (item.tokens || []).length)) {
      try {
        const payload = { session_id: item.sid || currentSid(), op_id: newOpId('ack') };
        if (item.changeId) payload.change_id = item.changeId;
        else payload.tokens = item.tokens || [];
        await api('/api/changes/ack-expired', payload);
      } catch (e) { /* 过期条目移出队列不阻塞；服务端不可用也能本地移除 */ }
    }
    return { ok: true };
  }

  const store = {
    V2_KEY: V2_KEY, VERSION: VERSION,
    flags: flags,
    state: function () { return RS; },
    prefs: function () { return Object.assign({}, RS.prefs); },
    setPrefs: function (patch) {
      if (!patch || typeof patch !== 'object') return;
      Object.assign(RS.prefs, patch);
      emit('prefs', patch);
    },
    subscribe: function (fn) {
      if (typeof fn !== 'function') return function () {};
      subs.add(fn);
      return function () { subs.delete(fn); };
    },
    emit: emit,
    touch: function (reason) { emit(reason || 'touch'); },
    queue: function () { return RS.items; },
    pending: function () { return RS.pending; },
    active: function () { return RS.items[RS.idx] || null; },
    busyOf: function (it) { return !!(it && it._id && RS.busy[it._id]); },
    setBusy: function (it, on) {
      if (!it) return;
      if (!it._id) it._id = itemKey(it);
      if (on) RS.busy[it._id] = true; else delete RS.busy[it._id];
    },
    restore: restoreFromStorage,
    save: persistNow,
    flush: function () {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
      persistNow();
    },
    snapshot: serialize,
    markSettled: function (tokens, label) {
      (tokens || []).forEach((t) => { if (t) RS.settled[t] = label === 'accepted' ? 'accepted' : (label === 'undone' ? 'undone' : (label || 'undone')); });
      emit('settled', { tokens: tokens || [], label: label || '' });
    },
    removeItem: function (it) {
      const i = RS.items.indexOf(it);
      if (i >= 0) RS.items.splice(i, 1);
      const pi = RS.pending.indexOf(it);
      if (pi >= 0) RS.pending.splice(pi, 1);
      if (RS.idx >= RS.items.length) RS.idx = Math.max(0, RS.items.length - 1);
      emit('remove', { item: it });
    },
    forgetToken: function (token) {
      const seen = new Set();
      [RS.pending, RS.items].forEach((arr) => {
        for (let i = arr.length - 1; i >= 0; i -= 1) {
          const it = arr[i];
          if (!it || seen.has(it)) continue;
          seen.add(it);
          const at = (it.tokens || []).indexOf(token);
          if (at < 0) continue;
          it.tokens.splice(at, 1);
          if (!it.tokens.length) {
            const pi = RS.pending.indexOf(it);
            if (pi >= 0) RS.pending.splice(pi, 1);
            const ii = RS.items.indexOf(it);
            if (ii >= 0) RS.items.splice(ii, 1);
          }
        }
      });
      if (RS.idx >= RS.items.length) RS.idx = Math.max(0, RS.items.length - 1);
      emit('forget-token', { token: token });
    },
    applyDiffMeta: applyDiffMeta,
    settleItem: settleItem,
    settleBatch: settleBatch,
    acceptHunk: acceptHunk,
    rejectHunk: rejectHunk,
    ackExpired: ackExpired,
    newOpId: newOpId,
    _resetForTests: function () {
      RS.items = []; RS.pending = []; RS.settled = {}; RS.idx = 0;
      RS.prefs = Object.assign({}, DEFAULT_PREFS); RS.busy = {}; RS.restored = false; RS.migratedFromV1 = false;
    },
  };
  K.reviewStore = store;

  /* 页面关闭前落盘（与工作区快照一致的兜底） */
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('beforeunload', function () {
      try { if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; } persistNow(); } catch (e) { /* ignore */ }
    });
  }
})();
