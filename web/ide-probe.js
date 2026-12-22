'use strict';
/* P6/T1 · IDE 本地任务事件探针（仅内存 / 可导出 JSON，无网络上报） */
(function () {
  const K = window.GMIDE || (window.GMIDE = {});
  const MAX = 4000, events = [], tasks = new Map(), counts = Object.create(null);
  let current = null;
  const now = () => (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  function mark(name, data) {
    const ev = Object.assign({ name: String(name), t: +now().toFixed(1) }, data && typeof data === 'object' ? data : {});
    if (current) ev.task = current;
    events.push(ev);
    if (events.length > MAX) events.splice(0, events.length - MAX);
    counts[ev.name] = (counts[ev.name] || 0) + 1;
    return ev;
  }
  function startTask(id, name) {
    const k = String(id);
    current = k;
    const t = { id: k, name: String(name || k), startedAt: now(), endedAt: 0, ok: null };
    tasks.set(k, t); mark('task.start', { taskId: k });
    return { id: k, name: t.name };
  }
  function endTask(id, res) {
    const k = String(id), t = tasks.get(k);
    if (!t) return null;
    const ok = !(res && res.ok === false);
    mark('task.end', { taskId: k, ok: ok });
    if (current === k) current = null;
    t.endedAt = now(); t.duration_ms = +(t.endedAt - t.startedAt).toFixed(1); t.ok = ok;
    return { id: k, name: t.name, duration_ms: t.duration_ms, ok: ok };
  }
  function reset() { events.length = 0; tasks.clear(); current = null; Object.keys(counts).forEach((k) => delete counts[k]); }
  function summarizeTask(t) {
    const es = events.filter((e) => e.task === t.id);
    const acts = es.filter((e) => e.name !== 'task.start' && e.name !== 'task.end');
    return { id: t.id, name: t.name, duration_ms: t.duration_ms != null ? t.duration_ms : null, ok: t.ok, action_events: acts.length, errors: acts.filter((e) => /\.error$/.test(e.name)).length, event_counts: acts.reduce((m, e) => { m[e.name] = (m[e.name] || 0) + 1; return m; }, {}) };
  }
  function summary() { return { generated_at: new Date().toISOString(), events: events.length, counts: Object.assign({}, counts), tasks: Array.from(tasks.values()).map(summarizeTask) }; }
  function exportData() { return { schema: 1, probe: 'ide-probe', generated_at: new Date().toISOString(), events: events.map((e) => Object.assign({}, e)), tasks: Array.from(tasks.values()).map(summarizeTask), counts: Object.assign({}, counts) }; }
  K.probe = { version: 'p6-t1', mark: mark, startTask: startTask, endTask: endTask,
    step: function (id, label) { mark('task.step', { taskId: String(id), label: String(label || '') }); },
    counter: function (name, n) { counts[name] = (counts[name] || 0) + (n == null ? 1 : Number(n)); return counts[name]; },
    reset: reset, summary: summary, export: exportData, events: events };
  window.__ideTaskMetrics = K.probe;
  window.ideProbe = mark;
})();
