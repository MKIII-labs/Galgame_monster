'use strict';
/* ============================================================
   IDE 统一后台任务中心（P4）
   ------------------------------------------------------------
   状态栏任务条：构建 / 编译 / 导出 / 调试 / 翻译等统一登记为任务。
   - start / update / finish / remove：任务生命周期；失败保留原因与重试入口
   - run(meta, worker)：带 AbortController 的通用执行器（取消 → 中止请求）
   - bindUi：在 #ide-status-tasks 做事件委托（点击聚焦 / 取消 / 重试，按钮均可键盘操作）
   - 对外只暴露 GMIDE.tasks，不直接依赖具体业务模块；没有任务时状态栏不占位
   ============================================================ */
(function () {
  const K = window.GMIDE || (window.GMIDE = {});
  const tasks = new Map();
  let seq = 0;
  let okTimerSeq = 0;

  function nowMs() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }
  function get(id) { return tasks.get(String(id)) || null; }
  function list() { return Array.from(tasks.values()); }
  function count() { return tasks.size; }
  function runningCount() {
    let n = 0;
    tasks.forEach((t) => { if (t.state === 'running') n += 1; });
    return n;
  }
  function notify() {
    try {
      if (typeof K.tasks.onChange === 'function') K.tasks.onChange();
    } catch (e) { /* 监听者异常不影响任务本身 */ }
  }
  function taskIcon(state) {
    return state === 'running' ? '◌' : (state === 'error' ? '✖' : '✓');
  }
  function render() {
    const host = document.getElementById('ide-status-tasks');
    if (!host) return;
    host.textContent = '';
    const arr = list().sort((a, b) => a.startedAt - b.startedAt);
    host.classList.toggle('hidden', !arr.length);
    arr.forEach((t) => {
      const wrap = document.createElement('span');
      wrap.className = 'ide-task-chip ide-task-' + t.state;
      wrap.dataset.taskId = t.id;
      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'ide-task-main';
      main.dataset.taskAct = 'focus';
      const tip = t.state === 'error'
        ? (t.label + ' 失败：' + (t.error || '未知错误'))
        : (t.label + (t.detail ? ' · ' + t.detail : ''));
      main.title = tip + '（点击聚焦）';
      main.setAttribute('aria-label', tip);
      const ico = document.createElement('span');
      ico.className = 'ide-task-ico';
      ico.setAttribute('aria-hidden', 'true');
      ico.textContent = taskIcon(t.state);
      const label = document.createElement('span');
      label.className = 'ide-task-label';
      label.textContent = t.label;
      main.appendChild(ico);
      main.appendChild(label);
      if (t.detail) {
        const dt = document.createElement('span');
        dt.className = 'ide-task-detail';
        dt.textContent = ' · ' + t.detail;
        main.appendChild(dt);
      }
      wrap.appendChild(main);
      if (t.state === 'error' && typeof t.retry === 'function') {
        const rb = document.createElement('button');
        rb.type = 'button';
        rb.className = 'ide-task-act';
        rb.dataset.taskAct = 'retry';
        rb.textContent = '重试';
        rb.title = '重试：' + t.label;
        rb.setAttribute('aria-label', '重试：' + t.label);
        wrap.appendChild(rb);
      }
      if (t.state === 'running' && typeof t.cancel === 'function') {
        const cb = document.createElement('button');
        cb.type = 'button';
        cb.className = 'ide-task-act ide-task-cancel';
        cb.dataset.taskAct = 'cancel';
        cb.textContent = '✕';
        cb.title = '取消任务：' + t.label;
        cb.setAttribute('aria-label', '取消任务：' + t.label);
        wrap.appendChild(cb);
      }
      host.appendChild(wrap);
    });
  }
  function start(meta) {
    const m = meta && typeof meta === 'object' ? meta : {};
    const id = String(m.id || ('task_' + (++seq)));
    const existing = tasks.get(id);
    if (existing && existing.state === 'running') {
      // 同一任务重复启动：沿用原任务并更新描述 / 回调，不叠加多条
      Object.assign(existing, {
        kind: m.kind || existing.kind,
        label: m.label || existing.label,
        detail: m.detail != null ? String(m.detail) : existing.detail,
        focus: typeof m.focus === 'function' ? m.focus : existing.focus,
        cancel: typeof m.cancel === 'function' ? m.cancel : existing.cancel,
        retry: typeof m.retry === 'function' ? m.retry : existing.retry,
      });
      render(); notify();
      return id;
    }
    const t = {
      id: id,
      kind: m.kind || 'task',
      label: m.label || '后台任务',
      detail: m.detail != null ? String(m.detail) : '',
      state: 'running',
      startedAt: nowMs(),
      doneAt: 0,
      error: '',
      progress: typeof m.progress === 'number' ? m.progress : null,
      focus: typeof m.focus === 'function' ? m.focus : null,
      cancel: typeof m.cancel === 'function' ? m.cancel : null,
      retry: typeof m.retry === 'function' ? m.retry : null,
    };
    tasks.set(id, t);
    render(); notify();
    return id;
  }
  function update(id, patch) {
    const t = get(id);
    if (!t) return null;
    Object.assign(t, patch || {});
    render(); notify();
    return t;
  }
  function remove(id) {
    const t = tasks.get(String(id));
    if (!t) return false;
    tasks.delete(String(id));
    render(); notify();
    return true;
  }
  function finish(id, res) {
    const t = get(id);
    if (!t) return null;
    const r = res && typeof res === 'object' ? res : {};
    const state = r.state === 'error' ? 'error' : 'ok';
    t.state = state;
    t.doneAt = nowMs();
    if (state === 'error') {
      t.error = String(r.error || t.error || '失败');
      t.detail = r.detail != null ? String(r.detail) : '';
      if (typeof r.retry === 'function') t.retry = r.retry;
      t.cancel = null;
      render(); notify();
      return t;
    }
    t.error = '';
    t.progress = 1;
    t.detail = r.detail != null ? String(r.detail) : '完成';
    t.cancel = null;
    render(); notify();
    const ttl = r.ttl != null ? Number(r.ttl) : 3500;
    const token = ++okTimerSeq;
    setTimeout(() => {
      const cur = tasks.get(t.id);
      if (cur === t && cur.state === 'ok' && token <= okTimerSeq) {
        tasks.delete(t.id);
        render(); notify();
      }
    }, Math.max(400, ttl));
    return t;
  }
  function clearFinished() {
    let n = 0;
    for (const [id, t] of Array.from(tasks.entries())) {
      if (t.state !== 'running') { tasks.delete(id); n += 1; }
    }
    render(); notify();
    return n;
  }
  /** 带取消的通用任务执行器：worker(signal, update) 返回 Promise；取消即中止 signal。 */
  function run(meta, worker) {
    const m = meta && typeof meta === 'object' ? meta : {};
    const ctrl = new AbortController();
    const id = start(Object.assign({}, m, {
      cancel: typeof m.cancel === 'function' ? m.cancel : (() => { try { ctrl.abort(); } catch (e) { /* 忽略 */ } }),
    }));
    const t = get(id);
    if (t) t.ctrl = ctrl;
    return Promise.resolve()
      .then(() => worker(ctrl.signal, (patch) => update(id, patch)))
      .then((result) => {
        if (ctrl.signal.aborted) {
          finish(id, { state: 'error', error: '已取消', detail: '已取消', retry: m.retry });
          return { ok: false, cancelled: true, error: '已取消' };
        }
        finish(id, { state: 'ok', detail: m.doneDetail || '完成', ttl: m.ttl });
        return { ok: true, result: result };
      }, (err) => {
        const aborted = ctrl.signal.aborted || (err && err.name === 'AbortError');
        if (aborted) {
          finish(id, { state: 'error', error: '已取消', detail: '已取消', retry: m.retry });
          return { ok: false, cancelled: true, error: '已取消' };
        }
        const msg = (err && err.message) || String(err || '失败');
        finish(id, { state: 'error', error: msg, detail: '失败', retry: m.retry });
        return { ok: false, error: msg };
      });
  }
  function bindUi() {
    const host = document.getElementById('ide-status-tasks');
    if (!host || host.dataset.bound === '1') { render(); return; }
    host.dataset.bound = '1';
    host.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-task-act]') : null;
      if (!btn) return;
      const wrap = btn.closest('.ide-task-chip');
      const t = wrap ? get(wrap.dataset.taskId) : null;
      if (!t) return;
      const act = btn.dataset.taskAct;
      e.preventDefault();
      if (act === 'focus') {
        try { if (typeof t.focus === 'function') t.focus(); } catch (err) { /* 聚焦失败不影响任务 */ }
      } else if (act === 'cancel') {
        if (t.cancel && !t.cancelling) {
          t.cancelling = true;
          try { t.cancel(); } catch (err) { /* 取消异常不阻塞 UI */ }
        }
      } else if (act === 'retry') {
        if (typeof t.retry === 'function') {
          try { t.retry(); } catch (err) { /* 忽略 */ }
        }
      }
    });
    render();
  }
  function resetForTests() {
    tasks.clear();
    render(); notify();
  }

  K.tasks = {
    version: 'p4',
    start, update, finish, remove, clearFinished, run, bindUi, render,
    get, list, count, running: runningCount, resetForTests,
    onChange: null,
  };
})();
