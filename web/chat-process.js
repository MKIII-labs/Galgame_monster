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

/* 折叠头状态：四态各有一句可读文案，不再只靠 6px 色点与边框色。
   recovered：过程中有工具失败但最终已完成 → 失败已恢复，不再显示红色「失败」。 */
function foldStatusText(kind, failed, running, recovered) {
  if (running) return '进行中';
  const k = String(kind || '');
  if (k === 'stopped') return '已停止';
  if (k === 'billing') return '余额不足';
  if (k === 'network' || k === 'server' || k === 'error') return '已中断';
  if (recovered) return '已完成';
  if (failed) return '失败';
  return '已完成';
}

/* 折叠头主标题：这一轮到底做了什么（唯一的大字信息）。
   优先第一段过程旁白，其次工具动作摘要，再其次最后一段思考的首句，
   最后退回「任务过程」。
   状态、步数、耗时各有独立字段，不再四项挤在同一行重复。 */
function processFoldTitle(flow) {
  if (!flow) return '任务过程';
  let base = '';
  const first = flow.querySelector('.proc-text');
  if (first) {
    const s = thinkLineSummary(procTextContent(first), true);
    if (s) base = clipText(s, 36);
  }
  if (!base) {
    const chips = processChips(flow, 2);
    if (chips.length) base = chips.join(' · ');
  }
  if (!base) {
    const thinks = flow.querySelectorAll('.think-body');
    const last = thinks.length ? thinks[thinks.length - 1] : null;
    if (last) {
      const s = thinkLineSummary(last.textContent || '', true);
      if (s) base = clipText(s, 36);
    }
  }
  // 标题是折叠态的主要入口：第一段旁白 / 思考摘要是纯英文（历史数据里的英文推理片段）时，
  // 改用结构化动作链，避免只看到 “The user says…” 这类无法识别的标题。
  // 只判断是否含中文，不按字数 / 关键词猜内容质量。
  if (base && !/[\u3400-\u9fff]/.test(base)) {
    const chain = processEventChain(flow, 2);
    if (chain) {
      base = clipText(chain, 36);
      // 标记标题已经来自动作链，收起态就不用再重复一行事件链
      flow._titleFromActions = true;
    } else if (flow.querySelector('.think')) {
      // 只有思考、没有工具：英文推理片段不适合当标题，退回统一的「思考」
      base = '思考';
    }
  } else if (base && /^[A-Za-z]/.test(base)
             && !flow.querySelector('.tool-card') && flow.querySelector('.think')) {
    // 只有思考、没有工具，且标题以英文开头（如 "The user says: …"）：统一成「思考」
    base = '思考';
  }
  if (!base && flow.querySelector('.ask-card')) base = '向你确认信息';
  if (!base) base = '任务过程';
  // 步骤编号已经由时间线内的 .step-node 表达，折叠头不再加「步骤 N ·」前缀
  return base;
}

/* 文本块是不是过程旁白。
   有终态 finish 时以它为交付边界：finish 前紧邻的正文 + finish 后的收尾留在正文，
   更早的重复总结稿收进过程；没有终态 finish 时才退回位置规则。
   两者都不看字数 / 关键词。 */
function foldIsFinishTool(name) {
  if (typeof isFinishTool === 'function') return isFinishTool(name);
  return /^(finish|done|complete|finished|task_done|task_complete|finish_task|agent_finish)$/
    .test(String(name || ''));
}

function foldIsReviewTool(name) {
  return String(name || '') === 'acceptance';
}

function foldToolNameAt(blocks, index, tools) {
  const b = blocks[index];
  if (!b || b.kind !== 'tool') return '';
  const t = tools[Number(b.i)];
  return t ? String(t.tool || '') : '';
}

/* 终态 finish：其后不再有生产类工具（验收 / 复核不算生产）。 */
function foldTerminalFinish(blocks, tools) {
  let last = -1;
  for (let i = 0; i < blocks.length; i += 1) {
    if (foldIsFinishTool(foldToolNameAt(blocks, i, tools))) last = i;
  }
  if (last < 0) return -1;
  for (let i = last + 1; i < blocks.length; i += 1) {
    const name = foldToolNameAt(blocks, i, tools);
    if (!name) continue;
    if (foldIsFinishTool(name) || foldIsReviewTool(name)) continue;
    return -1;
  }
  return last;
}

function foldPositionalNarration(blocks, index, tools) {
  for (let i = index + 1; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (!b || typeof b !== 'object') continue;
    if (b.kind === 'text') continue;
    if (b.kind === 'reasoning') return true;
    if (b.kind !== 'tool') continue;
    const t = tools[Number(b.i)];
    if (!t) continue;
    if (t.tool === 'ask_user') return false;
    if (foldIsFinishTool(t.tool)) continue;
    return true;
  }
  return false;
}

function textIsNarration(blocks, index, tools) {
  const list = Array.isArray(blocks) ? blocks : [];
  const rows = Array.isArray(tools) ? tools : [];
  const finish = foldTerminalFinish(list, rows);
  if (finish >= 0) {
    // finish 之后的收尾文字属于正文
    if (index > finish) return false;
    // finish 前紧邻、同一步骤的连续正文属于最终交付
    const step = list[finish] ? list[finish].step : null;
    for (let i = finish - 1; i >= 0; i -= 1) {
      const b = list[i];
      if (!b || b.kind !== 'text') break;
      if (step != null && b.step != null && String(b.step) !== String(step)) break;
      if (i === index) return false;
    }
    return true;
  }
  return foldPositionalNarration(list, index, rows);
}

/* 取 .proc-text 的正文，排除节点左上角的时间戳。 */
function procTextContent(el) {
  if (!el) return '';
  let out = '';
  el.childNodes.forEach((n) => {
    if (n.nodeType === 1 && n.classList && n.classList.contains('proc-ts')) return;
    out += n.textContent || '';
  });
  return out;
}

function clipText(s, n) {
  const t = String(s || '').trim();
  return t.length > n ? t.slice(0, Math.max(1, n - 1)) + '…' : t;
}

/* 过程节点时间戳：服务端 block.ts（秒）；旧数据没有就返回空。 */
function procClock(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n * 1000);
  const pad = (v) => String(v).padStart(2, '0');
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

// 过程统计：数真实步骤卡（工具 / 子代理 / Skill / 提问），不数思考块。
// 懒建卡时 DOM 里只有首屏的卡，历史渲染会把完整统计预挂在 flow 上。
function processStats(flow) {
  if (flow && flow._procStats) return flow._procStats;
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
  const running = row._flowWrap.classList.contains('running');
  const recovered = !running && st.failed > 0;
  if (row._flowMeta) {
    row._flowMeta.textContent = flowMetaText(st) + (recovered ? '（已恢复）' : '');
  }
  row._flowWrap.classList.toggle('has-fail', st.failed > 0 && !recovered);
  row._flowWrap.classList.toggle('has-recovered', recovered);
  const status = row._flowWrap.querySelector('.process-fold-status');
  if (status) {
    status.textContent = foldStatusText('', st.failed > 0 && !recovered, running, recovered);
  }
  syncFoldAria(row._flowWrap);
}

/* 折叠头 aria-label 统一从可见文案拼：标题 / 状态 / 规模 / 耗时只维护一份 */
function syncFoldAria(wrap) {
  if (!wrap) return;
  const head = wrap.querySelector('.process-fold-head');
  if (!head) return;
  const parts = [];
  ['.process-fold-title', '.process-fold-summary', '.process-fold-events', '.process-fold-status',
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
function chipsFromCounts(counts, limit) {
  const keys = Object.keys(counts || {}).sort((a, b) => counts[b] - counts[a]);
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

function processChips(flow, limit) {
  if (flow && flow._procKinds) return chipsFromCounts(flow._procKinds, limit);
  const counts = {};
  if (flow) {
    flow.querySelectorAll('.tool-card').forEach((c) => {
      const n = String(c._toolName || '');
      if (n) counts[n] = (counts[n] || 0) + 1;
    });
  }
  return chipsFromCounts(counts, limit);
}

/* 一条工具的「动作 + 目标」短文本：事件链与折叠头摘要共用，避免两处各写一份。 */
function toolEventText(name, args) {
  const tool = String(name || '');
  if (!tool) return '';
  const verb = (typeof TOOL_LABELS !== 'undefined' && TOOL_LABELS[tool])
    ? (TOOL_LABELS[tool][1] || tool)
    : ('调用 ' + tool.replace(/[._]+/g, ' '));
  let arg = '';
  if (typeof toolArgText === 'function' && args !== undefined) {
    try { arg = String(toolArgText(tool, args) || ''); } catch (e) { arg = ''; }
  }
  arg = arg.replace(/\s+/g, ' ').trim();
  if (arg.length > 24) arg = arg.slice(0, 23) + '…';
  return verb + (arg ? ' ' + arg : '');
}

/* 收起态事件链：按实际执行过的工具列出「动作 + 目标」，
   让折叠起来时也能看到这一轮到底碰了哪些文件 / 命令；
   只读卡片的工具名与参数，不按内容做判定。 */
function processEventChain(flow, limit) {
  const max = Number(limit) > 0 ? Number(limit) : 3;
  // 懒建卡时只建了首屏，事件链按渲染时记录的完整列表输出。
  if (flow && flow._procEvents) {
    const all = flow._procEvents;
    const out = all.slice(0, max);
    if (all.length > out.length) out.push('+' + (all.length - out.length));
    return out.join(' · ');
  }
  const cards = flow ? flow.querySelectorAll('.tool-card') : [];
  const out = [];
  for (let i = 0; i < cards.length && out.length < max; i += 1) {
    const c = cards[i];
    const name = String(c._toolName || '');
    if (!name) continue;
    out.push(toolEventText(name, c._toolArgs));
  }
  if (cards.length > out.length) out.push('+' + (cards.length - out.length));
  return out.join(' · ');
}

// 失败时直接跳到第一个失败步骤；折叠中会先展开
function jumpToFoldFailure(wrap, body) {
  if (!wrap || !body) return;
  if (wrap.classList.contains('collapsed')) {
    foldTransition(wrap, body, true, { cls: 'collapsed' });
    const head = wrap.querySelector('.process-fold-head');
    if (head) head.setAttribute('aria-expanded', 'true');
  }
  let bad = body.querySelector('.tool-card.failed, .tool-card.timed-out, .tool-group.failed');
  // 懒建卡时失败步骤可能还没生成节点：先展开剩余工具再找。
  if (!bad) {
    const chip = body.querySelector('.tool-lazy');
    if (chip) {
      chip.click();
      bad = body.querySelector('.tool-card.failed, .tool-card.timed-out, .tool-group.failed');
    }
  }
  if (!bad) return;
  try { bad.scrollIntoView({ block: 'center', behavior: GM_SMOOTH }); }
  catch (e) { bad.scrollIntoView(); }
  bad.classList.add('flash-fail');
  setTimeout(() => bad.classList.remove('flash-fail'), 1200);
}

/* 展开过程折叠时，把里面仍收起的步骤组一并打开：
   否则外层展开了，里面只剩一堆「工具组」折叠头，看起来仍像打不开。
   用户手动收起过的组保持收起，不被外层展开覆盖。 */
function expandFoldSteps(body) {
  if (!body) return;
  body.querySelectorAll('.tool-group.collapsed').forEach((el) => {
    const g = el._group;
    if (g && g.userToggled) return;
    if (g && typeof setToolGroupOpen === 'function') {
      setToolGroupOpen(g, true, false);
      return;
    }
    el.classList.remove('collapsed');
    const b = el.querySelector('.tool-group-body');
    if (b) {
      b.inert = false;
      b.removeAttribute('aria-hidden');
      b.style.maxHeight = '';
    }
    const h = el.querySelector('.tool-group-head');
    if (h) h.setAttribute('aria-expanded', 'true');
  });
}

let _foldSeq = 0;

/* 折叠开合记忆：按「会话 + 消息序号 + 过程组序号」记住用户最后一次选择。
   只存内存时切会话就丢；落 localStorage 后刷新也能还原。
   数量封顶 + 防抖写盘，避免长会话无限膨胀。 */
const FOLD_MEM_KEY = 'gm.fold.open.v4';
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
   顺序 = 状态点 / 标题 + 展开图标 / 摘要 / 事件链 / 状态文字 / 规模 / 耗时 / 失败入口。 */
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
  const caret = document.createElement('span');
  caret.className = 'process-fold-caret';
  caret.setAttribute('aria-hidden', 'true');
  // 固定用 ▾，收起态交给 CSS 旋转：字符 + 旋转各改一半会指错方向
  caret.textContent = '▾';
  // 展开图标紧跟标题：和参考图一样把「可展开」贴在动作文字旁边，
  // 不再固定到整行最右侧（宽屏下离标题太远，关联弱）。
  const titleRow = document.createElement('span');
  titleRow.className = 'process-fold-title-row';
  titleRow.appendChild(title);
  titleRow.appendChild(caret);
  const summary = document.createElement('span');
  summary.className = 'process-fold-summary';
  summary.textContent = o.summary || '';
  const events = document.createElement('span');
  events.className = 'process-fold-events';
  events.textContent = o.events || '';
  const main = document.createElement('span');
  main.className = 'process-fold-main';
  main.appendChild(titleRow);
  main.appendChild(summary);
  main.appendChild(events);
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
  head.appendChild(dot);
  head.appendChild(main);
  head.appendChild(status);
  head.appendChild(meta);
  head.appendChild(time);
  head.appendChild(failBtn);
  return { head: head, dot: dot, title: title, summary: summary, events: events,
           status: status, meta: meta, time: time, failBtn: failBtn, caret: caret };
}

// 过程折叠：思考 + 工具在上，最终答案在下；默认收起。
// open：true / false 表示用户已表达过开合意愿；undefined 走默认规则（失败展开）。
// foldKey：记忆键；有值时点击开合会写回，重渲染 / 切会话 / 刷新后还原。
function buildProcessFold(flow, timing, endKind, open, older, foldKey) {
  const st = processStats(flow);
  const kind = String(endKind || '');
  const hardFailed = kind === 'network' || kind === 'server' || kind === 'error' || kind === 'billing';
  // 中间步骤踩过坑、最终已完成：用中性「已恢复」样式，避免红标和「已完成」打架（S2）。
  const recovered = !hardFailed && st.failed > 0 && (kind === '' || kind === 'done');
  const failed = hardFailed || (st.failed > 0 && !recovered);
  // 默认收起：失败也不再自动展开，避免一条长任务把页面撑满；
  // 失败状态仍用红点 +「查看失败」入口提示，点击后会自动展开并跳到失败步骤。
  const shouldOpen = (open === true || open === false) ? open : false;
  const wrap = document.createElement('div');
  wrap.className = 'process-fold' + (shouldOpen ? '' : ' collapsed')
    + (failed ? ' has-fail' : '')
    + (recovered ? ' has-recovered' : '')
    + (kind === 'stopped' ? ' stopped' : '')
    + (!kind || kind === 'done' ? ' done' : '')
    + (flow.querySelector('.tool-result-media') ? ' has-media' : '')
    + (older ? ' is-older' : '');
  wrap.setAttribute('aria-busy', wrap.classList.contains('running') ? 'true' : 'false');
  const titleText = processFoldTitle(flow);
  // 收起态保留最后一句关键旁白；与标题相同就不重复占一行。
  const procTexts = flow.querySelectorAll('.proc-text');
  const lastText = procTexts.length ? procTexts[procTexts.length - 1] : null;
  const baseTitle = titleText.replace(/^步骤 \d+ · /, '');
  const summaryRaw = lastText
    ? clipText(thinkLineSummary(procTextContent(lastText), true), 48) : '';
  const eventsText = flow._titleFromActions ? '' : processEventChain(flow, 3);
  // 收起态保留最后一句结论；事件链仍单独一行，方便追溯碰过哪些文件。
  // 两者并存最多三行，移动端会隐藏摘要行。
  const summaryText = summaryRaw && summaryRaw !== baseTitle ? summaryRaw : '';
  const parts = buildFoldHead({
    title: titleText,
    status: foldStatusText(kind, failed, false, recovered),
    summary: summaryText,
    events: eventsText,
  });
  const head = parts.head;
  parts.meta.textContent = flowMetaText(st) + (recovered ? '（已恢复）' : '');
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
    foldTransition(wrap, body, next, { cls: 'collapsed', ms: 180 });
    if (next) expandFoldSteps(body);
    head.setAttribute('aria-expanded', next ? 'true' : 'false');
    // 收起时如果焦点在体内，移回折叠头，避免焦点留在 display:none 的内容里
    if (!next && document.activeElement && body.contains(document.activeElement)) {
      head.focus();
    }
    if (foldKey) foldMemSet(foldKey, next);
  };
  head.onclick = () => toggle(true);
  makeClickable(head, () => toggle(false), '展开 / 收起过程');
  head.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
  syncFoldAria(wrap);
  observeProcessFold(wrap);
  return wrap;
}
