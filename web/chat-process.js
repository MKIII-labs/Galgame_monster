'use strict';

/* 聊天过程折叠：折叠头 / 步骤统计 / 开合记忆。
   从 chat.js 原样搬出（经典脚本，仍共享全局作用域），加载顺序见 index.html：
   本文件排在 chat.js 之前。
   外部依赖（运行时全局）：foldIsOpen / foldTransition / makeClickable（core.js）、
   observeProcessFold（follow.js）、thinkLineSummary（chat.js）、
   TOOL_SUMMARY / TOOL_LABELS / state / GM_SMOOTH。 */
function workDuration(ms) {
  const sec = Math.max(1, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return sec + ' 秒';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m + ' 分' + (s ? ' ' + s + ' 秒' : '');
}

/* 折叠头状态：四态各有一句可读文案，不再只靠 6px 色点与边框色 */
function foldStatusText(kind, failed, running) {
  if (running) return '进行中';
  const k = String(kind || '');
  if (k === 'stopped') return '已停止';
  if (k === 'billing') return '余额不足';
  if (k === 'network' || k === 'server' || k === 'error') return '已中断';
  if (failed) return '失败';
  return '已完成';
}

/* 折叠头主标题：这一轮到底做了什么（唯一的大字信息）。
   优先工具动作摘要，其次最后一段思考的首句，最后退回「任务过程」。
   状态、步数、耗时各有独立字段，不再四项挤在同一行重复。 */
function processFoldTitle(flow) {
  if (!flow) return '任务过程';
  const chips = processChips(flow, 2);
  if (chips.length) return chips.join(' · ');
  const thinks = flow.querySelectorAll('.think-body');
  const last = thinks.length ? thinks[thinks.length - 1] : null;
  if (last) {
    const s = thinkLineSummary(last.textContent || '', true);
    if (s) return clipText(s, 36);
  }
  if (flow.querySelector('.ask-card')) return '向你确认信息';
  return '任务过程';
}

function clipText(s, n) {
  const t = String(s || '').trim();
  return t.length > n ? t.slice(0, Math.max(1, n - 1)) + '…' : t;
}

// 过程统计：数真实步骤卡（工具 / 子代理 / Skill / 提问），不数思考块。
function processStats(flow) {
  const cards = flow
    ? flow.querySelectorAll('.tool-card, .subagent-card, .explore-batch-card, .skcard, .ask-card')
    : [];
  let failed = 0;
  cards.forEach((c) => {
    if (c.classList.contains('failed') || c.classList.contains('timed-out')) failed += 1;
  });
  return { steps: cards.length, failed: failed };
}

function flowMetaText(st) {
  const parts = [];
  if (st.steps) parts.push(st.steps + ' 步');
  if (st.failed) parts.push(st.failed + ' 步失败');
  return parts.join(' · ');
}

// 流式过程中每完成一个工具就刷新一次折叠头的统计（stream.js 建头时挂了 _flowMeta）
function updateFlowMeta(row) {
  if (!row || !row._flowWrap) return;
  const st = processStats(row._flow);
  if (row._flowMeta) row._flowMeta.textContent = flowMetaText(st);
  row._flowWrap.classList.toggle('has-fail', st.failed > 0);
  const status = row._flowWrap.querySelector('.process-fold-status');
  if (status) {
    status.textContent = foldStatusText('', st.failed > 0,
      row._flowWrap.classList.contains('running'));
  }
  syncFoldAria(row._flowWrap);
}

/* 折叠头 aria-label 统一从可见文案拼：标题 / 状态 / 规模 / 耗时只维护一份 */
function syncFoldAria(wrap) {
  if (!wrap) return;
  const head = wrap.querySelector('.process-fold-head');
  if (!head) return;
  const parts = [];
  ['.process-fold-title', '.process-fold-status',
   '.process-fold-meta', '.process-fold-time'].forEach((sel) => {
    const el = wrap.querySelector(sel);
    const t = el && el.textContent.trim();
    if (t) parts.push(t);
  });
  head.setAttribute('aria-label', '过程：' + parts.join('，') + '，点击展开或收起');
}

// 当前步骤高亮：并行的多个工具会同时高亮，完成一个灭一个。
// 只影响样式，不改变过程流的排布 / 折叠状态。
function markProcessStep(card) {
  if (!card || !card.classList) return;
  card.classList.add('is-current');
  const g = card.closest ? card.closest('.tool-group') : null;
  if (g) g.classList.add('current');
}

function unmarkProcessStep(card) {
  if (!card || !card.classList) return;
  card.classList.remove('is-current');
  const g = card.closest ? card.closest('.tool-group') : null;
  if (g && !g.querySelector('.tool-card.is-current')) g.classList.remove('current');
}

// 动作摘要：把这一组工具按 TOOL_SUMMARY 聚合成「读取 2 个文件」这类短标签
function processChips(flow, limit) {
  const counts = {};
  if (flow) {
    flow.querySelectorAll('.tool-card').forEach((c) => {
      const n = String(c._toolName || '');
      if (n) counts[n] = (counts[n] || 0) + 1;
    });
  }
  const keys = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  const max = Number(limit) > 0 ? Number(limit) : 2;
  const out = keys.slice(0, max).map((k) => {
    const fmt = (typeof TOOL_SUMMARY !== 'undefined') ? TOOL_SUMMARY[k] : null;
    if (fmt) return fmt(counts[k]);
    const label = (typeof TOOL_LABELS !== 'undefined')
      ? (TOOL_LABELS[k] || [null, k.replace(/[._]+/g, ' ')])[1] : k;
    return label + ' ×' + counts[k];
  });
  if (keys.length > max) out.push('+' + (keys.length - max));
  return out;
}

// 失败时直接跳到第一个失败步骤；折叠中会先展开
function jumpToFoldFailure(wrap, body) {
  if (!wrap || !body) return;
  if (wrap.classList.contains('collapsed')) {
    foldTransition(wrap, body, true, { cls: 'collapsed' });
    const head = wrap.querySelector('.process-fold-head');
    if (head) head.setAttribute('aria-expanded', 'true');
  }
  const bad = body.querySelector('.tool-card.failed, .tool-card.timed-out, .tool-group.failed');
  if (!bad) return;
  try { bad.scrollIntoView({ block: 'center', behavior: GM_SMOOTH }); }
  catch (e) { bad.scrollIntoView(); }
  bad.classList.add('flash-fail');
  setTimeout(() => bad.classList.remove('flash-fail'), 1200);
}

/* 展开过程折叠时，把里面仍然收起的步骤组一并打开：
   否则外层展开了，里面只剩一堆「工具组」折叠头，看起来仍像打不开。 */
function expandFoldSteps(body) {
  if (!body) return;
  body.querySelectorAll('.tool-group.collapsed').forEach((el) => {
    el.classList.remove('collapsed');
    const b = el.querySelector('.tool-group-body');
    if (b) b.style.maxHeight = '';
    const h = el.querySelector('.tool-group-head');
    if (h) h.setAttribute('aria-expanded', 'true');
  });
}

let _foldSeq = 0;

/* 折叠开合记忆：按「会话 + 消息序号 + 过程组序号」记住用户最后一次选择。
   只存内存时切会话就丢；落 localStorage 后刷新也能还原。
   数量封顶 + 防抖写盘，避免长会话无限膨胀。 */
const FOLD_MEM_KEY = 'gm.fold.open.v2';
const FOLD_MEM_MAX = 400;
let _foldMem = null;
let _foldMemTimer = 0;

function foldMemStore() {
  if (_foldMem) return _foldMem;
  _foldMem = {};
  try {
    const obj = JSON.parse(localStorage.getItem(FOLD_MEM_KEY) || 'null');
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) _foldMem = obj;
  } catch (e) { _foldMem = {}; }
  return _foldMem;
}

function foldMemKey(base, idx) {
  return String((state.sessions && state.sessions.current) || '') + '|' + base + '|' + idx;
}

function foldMemGet(key) {
  const v = foldMemStore()[key];
  return typeof v === 'boolean' ? v : null;
}

function foldMemSet(key, open) {
  const store = foldMemStore();
  store[key] = !!open;
  const keys = Object.keys(store);
  if (keys.length > FOLD_MEM_MAX) {
    keys.slice(0, keys.length - FOLD_MEM_MAX).forEach((k) => { delete store[k]; });
  }
  clearTimeout(_foldMemTimer);
  _foldMemTimer = setTimeout(() => {
    try { localStorage.setItem(FOLD_MEM_KEY, JSON.stringify(store)); }
    catch (e) { /* 配额满时放弃持久化，本次会话内仍生效 */ }
  }, 250);
}

/* ---- 悬停 / 选区保护 ----
   用户正在拖选文字时，折叠头点击不生效；自动收起遇到悬停或选区也先让路。
   否则拖选的终点落在折叠头上会立刻收起，选中的内容直接消失。 */
function foldSelectionActive(el) {
  try {
    const sel = window.getSelection && window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    if (!el) return true;
    const r = sel.getRangeAt(0);
    return el.contains(r.startContainer) || el.contains(r.endContainer);
  } catch (e) { return false; }
}

function foldAutoCollapseBlocked(el) {
  if (!el || !el.isConnected) return false;
  try { if (el.matches(':hover')) return true; } catch (e) { /* 忽略 */ }
  return foldSelectionActive(el);
}

/* 统一折叠头：流式与历史回显共用同一套结构，避免两处各写一份后走样。
   顺序 = 状态点 / 做了什么 / 状态文字 / 规模 / 耗时 / 失败入口 / 展开图标。 */
function buildFoldHead(opts) {
  const o = opts || {};
  const head = document.createElement('div');
  head.className = 'process-fold-head';
  const dot = document.createElement('span');
  dot.className = 'process-fold-dot';
  dot.setAttribute('aria-hidden', 'true');
  const title = document.createElement('span');
  title.className = 'process-fold-title';
  title.textContent = o.title || '任务过程';
  const status = document.createElement('span');
  status.className = 'process-fold-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.textContent = o.status || '';
  const meta = document.createElement('span');
  meta.className = 'process-fold-meta';
  const time = document.createElement('span');
  time.className = 'process-fold-time';
  const failBtn = document.createElement('button');
  failBtn.type = 'button';
  failBtn.className = 'process-fold-fail';
  failBtn.textContent = '查看失败';
  const caret = document.createElement('span');
  caret.className = 'process-fold-caret';
  caret.setAttribute('aria-hidden', 'true');
  // 固定用 ▾，收起态交给 CSS 旋转：字符 + 旋转各改一半会指错方向
  caret.textContent = '▾';
  head.appendChild(dot);
  head.appendChild(title);
  head.appendChild(status);
  head.appendChild(meta);
  head.appendChild(time);
  head.appendChild(failBtn);
  head.appendChild(caret);
  return { head: head, dot: dot, title: title, status: status,
           meta: meta, time: time, failBtn: failBtn, caret: caret };
}

// 过程折叠：思考 + 工具在上，最终答案在下；默认收起。
// open：true / false 表示用户已表达过开合意愿；undefined 走默认规则（失败展开）。
// foldKey：记忆键；有值时点击开合会写回，重渲染 / 切会话 / 刷新后还原。
function buildProcessFold(flow, timing, endKind, open, older, foldKey) {
  const st = processStats(flow);
  const kind = String(endKind || '');
  const failed = st.failed > 0
    || kind === 'network' || kind === 'server' || kind === 'error' || kind === 'billing';
  // 默认收起：失败也不再自动展开，避免一条长任务把页面撑满；
  // 失败状态仍用红点 +「查看失败」入口提示，点击后会自动展开并跳到失败步骤。
  const shouldOpen = (open === true || open === false) ? open : false;
  const wrap = document.createElement('div');
  wrap.className = 'process-fold' + (shouldOpen ? '' : ' collapsed')
    + (failed ? ' has-fail' : '')
    + (kind === 'stopped' ? ' stopped' : '')
    + (!kind || kind === 'done' ? ' done' : '')
    + (flow.querySelector('.tool-result-media') ? ' has-media' : '')
    + (older ? ' is-older' : '');
  const parts = buildFoldHead({
    title: processFoldTitle(flow),
    status: foldStatusText(kind, failed, false),
  });
  const head = parts.head;
  parts.meta.textContent = flowMetaText(st);
  parts.time.textContent = timing && timing.total_ms ? workDuration(timing.total_ms) : '';
  const body = document.createElement('div');
  body.className = 'process-fold-body';
  const bodyId = 'pf-' + (++_foldSeq);
  body.id = bodyId;
  head.setAttribute('aria-controls', bodyId);
  body.appendChild(flow);
  wrap.appendChild(head);
  wrap.appendChild(body);
  parts.failBtn.onclick = (e) => {
    e.stopPropagation();
    jumpToFoldFailure(wrap, body);
  };
  // mousedown 时先记下「是否正在拖选」：click 触发时浏览器已经把选区清掉了
  let selGuard = false;
  head.addEventListener('mousedown', () => { selGuard = foldSelectionActive(wrap); });
  const toggle = (fromClick) => {
    if (fromClick && selGuard) { selGuard = false; return; }
    selGuard = false;
    const next = !foldIsOpen(wrap, 'collapsed');
    foldTransition(wrap, body, next, { cls: 'collapsed' });
    if (next) expandFoldSteps(body);
    head.setAttribute('aria-expanded', next ? 'true' : 'false');
    if (foldKey) foldMemSet(foldKey, next);
  };
  head.onclick = () => toggle(true);
  makeClickable(head, () => toggle(false), '展开 / 收起过程');
  head.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
  syncFoldAria(wrap);
  observeProcessFold(wrap);
  return wrap;
}
