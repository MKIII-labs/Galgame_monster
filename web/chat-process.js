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
/* 结束原因分类：过程折叠头 / 收尾区 / 流式收尾共用同一份失败口径，避免一边「已完成」一边「未完成」。 */
const END_FAIL_KINDS = ['network', 'server', 'error', 'billing', 'length', 'max_rounds', 'empty'];
const END_STOP_KINDS = ['stopped', 'paused', 'budget'];
/* 折叠头状态：四态各有一句可读文案，不再只靠 6px 色点与边框色。
   recovered：过程中有工具失败但最终已完成 → 失败已恢复，不再显示红色「失败」。 */
function foldStatusText(kind, failed, running, recovered) {
  if (running) return '进行中';
  const k = String(kind || '');
  if (END_STOP_KINDS.includes(k)) return '已停止';
  if (k === 'billing') return '余额不足';
  if (k === 'network' || k === 'server' || k === 'error') return '已中断';
  if (k === 'length' || k === 'max_rounds' || k === 'empty') return '未完成';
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
  const fold = flow.closest && flow.closest('.process-fold');
  if (fold && fold._runTitle) return fold._runTitle;
  let base = '';
  // 动作链优先：读取 N 个文件 → 修改 xxx → pytest 3 passed
  const chain = processActionChain(flow, 3);
  if (chain) {
    base = clipText(chain, 44);
    flow._titleFromActions = true;
  }
  // 没有工具时才用首段过程旁白兜底；块结构标记为元描述的旁白不作为标题
  if (!base) {
    const texts = flow.querySelectorAll('.proc-text');
    for (let i = 0; i < texts.length; i += 1) {
      const el = texts[i];
      if (el.dataset && el.dataset.meta === '1') continue;
      const raw = procTextContent(el);
      if (!raw.trim()) continue;
      if (typeof blockMetaOpen === 'function' && blockMetaOpen(raw)) continue;
      if (typeof isAnswerPreambleText === 'function' && isAnswerPreambleText(raw)) continue;
      const s = thinkLineSummary(raw, true);
      if (s) {
        base = clipText(s, 36);
        break;
      }
    }
  }
  if (!base) {
    const thinks = flow.querySelectorAll('.think-body');
    const first = thinks.length ? thinks[0] : null;
    if (first) {
      const raw = first.textContent || '';
      const meta = (typeof blockMetaOpen === 'function' && blockMetaOpen(raw))
        || (typeof isAnswerPreambleText === 'function' && isAnswerPreambleText(raw));
      const s = thinkLineSummary(raw, true);
      if (s && !meta) base = clipText(s, 36);
    }
  }
  // 标题是折叠态的主要入口：第一段旁白 / 思考摘要是纯英文（历史数据里的英文推理片段）时，
  // 改用结构化动作链，避免只看到 “The user says…” 这类无法识别的标题。
  // 只判断是否含中文，不按字数 / 关键词猜内容质量。
  if (base && !/[\u3400-\u9fff]/.test(base)) {
    const chain2 = processActionChain(flow, 3);
    if (chain2) {
      base = clipText(chain2, 44);
      flow._titleFromActions = true;
    } else if (flow.querySelector('.think')) {
      base = '思考';
    }
  } else if (base && /^[A-Za-z]/.test(base) && !flow.querySelector('.tool-card') && flow.querySelector('.think')) {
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
  return /^(finish|done|complete|finished|task_done|task_complete|finish_task|agent_finish)$/.test(String(name || ''));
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
  const body = el.querySelector && el.querySelector('.proc-note-body');
  if (body) return body.textContent || '';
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
// 历史渲染会把完整统计预挂在 flow 上。
function processStats(flow) {
  if (flow && flow._procStats) return flow._procStats;
  const cards = flow
    ? flow.querySelectorAll('.tool-card, .subagent-card, .explore-batch-card, .skcard, .ask-card')
    : [];
  let failed = 0;
  cards.forEach((c) => {
    if (c.classList.contains('failed') || c.classList.contains('timed-out')) failed += 1;
  });
  const think = flow ? flow.querySelectorAll('.think').length : 0;
  return { steps: cards.length, failed: failed, think: think };
}
function flowMetaText(st) {
  const parts = [];
  if (st && (st.steps || st.think)) {
    if (st.steps) parts.push('工具步骤 ' + st.steps);
    if (st.think) parts.push('思考 ' + st.think);
  }
  if (st && st.failed) parts.push('失败 ' + st.failed);
  return parts.join(' · ');
}
// 流式过程中每完成一个工具就刷新一次折叠头的统计（stream.js 建头时挂了 _flowMeta）
function updateFlowMeta(row) {
  if (!row || !row._flowWrap) return;
  const st = processStats(row._flow);
  const running = row._flowWrap.classList.contains('running');
  const recovered = !running && st.failed > 0;
  if (row._flowMeta) {
    row._flowMeta.textContent = recovered
      ? flowMetaText({ steps: st.steps, think: st.think, failed: 0 })
      : flowMetaText(st);
  }
  row._flowWrap.classList.toggle('has-fail', st.failed > 0 && !recovered);
  row._flowWrap.classList.toggle('has-recovered', recovered);
  const status = row._flowWrap.querySelector('.process-fold-status');
  if (status) status.textContent = foldStatusText('', st.failed > 0 && !recovered, running, recovered);
  syncFoldAria(row._flowWrap);
  if (typeof applyRunEnvelope === 'function') {
    try { applyRunEnvelope(row); } catch (e) { /* 阶段刷新失败不影响流式 */ }
  }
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
  const toggle = wrap.querySelector('.process-fold-toggle');
  if (toggle) toggle.textContent = wrap.classList.contains('collapsed') ? '展开过程' : '收起过程';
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
// 动作链数据：历史优先用预挂的 _procActions（未建卡也能统计），实时从工具卡读取。
function flowActionList(flow) {
  if (!flow) return [];
  if (Array.isArray(flow._procActions)) return flow._procActions;
  const out = [];
  flow.querySelectorAll('.tool-card').forEach((c) => {
    const name = String(c._toolName || '');
    if (!name) return;
    out.push({
      name: name, args: c._toolArgs || {}, result: String(c._toolResult || ''),
      ok: c._toolOk !== false && !c.classList.contains('failed') && !c.classList.contains('timed-out'),
      write: !!c._toolArgs && /^(write|edit|multi_edit|apply)/i.test(name),
    });
  });
  return out;
}
function actionShortPath(path) {
  const s = String(path || '').replace(/\\/g, '/');
  const base = s.split('/').pop() || s;
  return clipText(base, 20);
}
function actionPaths(args) {
  const out = [];
  const add = (v) => { if (typeof v === 'string' && v.trim()) out.push(v.trim()); };
  if (!args || typeof args !== 'object') return out;
  add(args.path); add(args.file); add(args.target);
  ['paths', 'files'].forEach((k) => {
    if (Array.isArray(args[k])) args[k].forEach(add);
  });
  return out;
}
/* 命令短名：取可执行文件名；`python -m pytest -q` → `pytest`。 */
function actionCommandLabel(args) {
  let parts = [];
  if (args && Array.isArray(args.argv)) {
    parts = args.argv.map((x) => String(x || '').trim()).filter(Boolean);
  } else if (args) {
    const raw = String(args.command || args.cmd || args.script || '').trim();
    if (raw) parts = raw.split(/\s+/).filter(Boolean);
  }
  if (!parts.length) return '命令';
  let i = 0;
  while (i < parts.length) {
    const base = (parts[i].split(/[\\/]/).pop() || '').toLowerCase().replace(/\.exe$/, '');
    if (/^python(\d+(\.\d+)?)?$/.test(base) || base === 'py' || base === 'node') {
      i += 1;
      if (parts[i] === '-m' || parts[i] === '-c' || parts[i] === '-e') { i += 1; break; }
      if (parts[i] && !parts[i].startsWith('-')) break;
      continue;
    }
    break;
  }
  const token = parts[i] || parts[0] || '';
  const base = token.split(/[\\/]/).pop() || token;
  return clipText(base.replace(/\.(exe|cmd|bat|ps1|sh)$/i, ''), 18) || '命令';
}
function actionCommandOutcome(result, ok) {
  const r = String(result || '');
  const passed = r.match(/(\d+)\s+passed\b/i);
  if (passed) return passed[1] + ' passed';
  const failed = r.match(/(\d+)\s+failed\b/i);
  if (failed) return failed[1] + ' failed';
  if (/结论[:：]\s*成功/.test(r)) return '成功';
  if (/结论[:：]\s*失败/.test(r)) return '失败';
  return ok ? '完成' : '失败';
}
/* 动作链摘要：读取 N 个文件 → 修改 xxx → pytest 3 passed（最多 3 段）。 */
function actionChainText(actions, limit) {
  const max = Number(limit) > 0 ? Number(limit) : 3;
  const readPaths = new Set();
  const editPaths = [];
  let readCount = 0;
  let editCount = 0;
  let verifyText = '';
  let memCount = 0;
  let otherCount = 0;
  (actions || []).forEach((t) => {
    if (!t || !t.name) return;
    const low = String(t.name).toLowerCase();
    const args = (t.args && typeof t.args === 'object') ? t.args : {};
    if (/^memory/.test(low)) { memCount += 1; return; }
    if (/^(read|read_file|read_files|list|list_dir|glob|grep|search|find|fetch|web|explore|codeindex|repomap|lsp|note\.|doc\.|attachment)/.test(low)) {
      readCount += 1;
      actionPaths(args).forEach((p) => readPaths.add(p));
      return;
    }
    if (/^(edit_file|write_file|multi_edit|apply_patch|patch|edit|move|rename|copy|delete|make_dir|create|apply_worktree)/.test(low)) {
      editCount += 1;
      actionPaths(args).forEach((p) => { if (editPaths.indexOf(p) < 0) editPaths.push(p); });
      return;
    }
    if (/^(run|run_command|terminal|exec|bash|test|check|check_code|acceptance|verify|render|preview)/.test(low)) {
      if (/^(run|run_command|terminal|exec|bash|test|check|check_code|verify)$/.test(low)) {
        verifyText = actionCommandLabel(args) + ' ' + actionCommandOutcome(t.result, t.ok !== false);
      } else if (!verifyText) {
        verifyText = t.ok === false ? '验证失败' : '验证通过';
      }
      return;
    }
    otherCount += 1;
  });
  const segs = [];
  if (readCount) segs.push(readPaths.size ? '读取 ' + readPaths.size + ' 个文件' : '读取 ' + readCount + ' 次');
  if (editCount) {
    if (editPaths.length === 1) segs.push('修改 ' + actionShortPath(editPaths[0]));
    else if (editPaths.length > 1) segs.push('修改 ' + editPaths.length + ' 个文件');
    else segs.push('修改 1 处');
  }
  if (verifyText) segs.push(verifyText.trim());
  if (memCount) segs.push('写入记忆');
  if (!segs.length && otherCount) segs.push('执行 ' + otherCount + ' 步');
  return segs.slice(0, max).join(' → ');
}
function processActionChain(flow, limit) {
  return actionChainText(flowActionList(flow), limit);
}
/* 收起态事件链：与动作链同源，用箭头 + 结果动词表达「读取 → 修改 → 验证结果」。 */
function processEventChain(flow, limit) {
  return processActionChain(flow, limit);
}
/* 把目标元素在各层滚动容器（历史过程体限高滚动 + #chat）里居中。
   不用 scrollIntoView：展开动画收尾的布局变动会把它打断，只滚内层不滚主窗口。 */
function centerInScrollers(el) {
  if (!el) return;
  let node = el.parentElement;
  while (node && node.nodeType === 1) {
    const oy = getComputedStyle(node).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && node.scrollHeight > node.clientHeight + 1) {
      const er = el.getBoundingClientRect();
      const nr = node.getBoundingClientRect();
      const max = node.scrollHeight - node.clientHeight;
      const target = node.scrollTop + (er.top - nr.top) - (node.clientHeight - er.height) / 2;
      const top = Math.max(0, Math.min(max, target));
      if (node.id === 'chat' && typeof CHAT_FOLLOW !== 'undefined' && CHAT_FOLLOW) {
        CHAT_FOLLOW.writeTop(top);
      } else {
        node.scrollTop = top;
      }
    }
    node = node.parentElement;
  }
}
function locateFoldFailure(body) {
  if (!body) return;
  const bad = body.querySelector('.tool-card.failed, .tool-card.timed-out, .tool-group.failed');
  if (!bad) return;
  // 用户是主动跳去看失败步骤的：先停下自动贴底，否则展开后的 Resize/跟随
  // 会把主窗口立刻拉回底部，目标又跑出视口。
  if (typeof CHAT_FOLLOW !== 'undefined' && CHAT_FOLLOW) {
    CHAT_FOLLOW.cancel();
    if (CHAT_FOLLOW.isPinned()) CHAT_FOLLOW.unpin('failure-jump');
  }
  centerInScrollers(bad);
  bad.classList.add('flash-fail');
  setTimeout(() => bad.classList.remove('flash-fail'), 1200);
}
// 失败时直接跳到第一个失败步骤；折叠中会先展开。
// 展开动画期间布局还在变，立即滚动会把目标甩出视口，所以等过渡结束再定位。
function jumpToFoldFailure(wrap, body) {
  if (!wrap || !body) return;
  if (!wrap.classList.contains('collapsed')) {
    locateFoldFailure(body);
    return;
  }
  if (typeof syncRunSheet === 'function') syncRunSheet(wrap, true);
  let located = false;
  const locate = () => {
    if (located) return;
    located = true;
    locateFoldFailure(body);
  };
  foldTransition(wrap, body, true, { cls: 'collapsed', done: locate });
  setTimeout(locate, 240);
  const head = wrap.querySelector('.process-fold-head');
  if (head) head.setAttribute('aria-expanded', 'true');
  if (typeof syncFoldAria === 'function') syncFoldAria(wrap);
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
const FOLD_MEM_KEY = 'gm.fold.open.v5';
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
  const toggle = document.createElement('span');
  toggle.className = 'process-fold-toggle';
  toggle.setAttribute('aria-hidden', 'true');
  toggle.textContent = '展开过程';
  const phases = document.createElement('span');
  phases.className = 'run-phases';
  const meta = document.createElement('span');
  meta.className = 'process-fold-meta';
  const time = document.createElement('span');
  time.className = 'process-fold-time';
  const failBtn = document.createElement('button');
  failBtn.type = 'button';
  failBtn.className = 'process-fold-fail';
  failBtn.textContent = '查看失败';
  // 第一行顺序对齐 04：状态徽标 → 任务标题 → 元信息（步数 / 耗时）→ 展开按钮
  head.appendChild(dot);
  head.appendChild(status);
  head.appendChild(main);
  head.appendChild(meta);
  head.appendChild(time);
  head.appendChild(failBtn);
  head.appendChild(toggle);
  head.appendChild(phases);
  return { head: head, dot: dot, title: title, summary: summary, events: events,
           status: status, meta: meta, time: time, failBtn: failBtn, caret: caret, phases: phases, toggle: toggle };
}
// 过程折叠：思考 + 工具在上，最终答案在下；默认收起。
// open：true / false 表示用户已表达过开合意愿；undefined 走默认规则（失败展开）。
// foldKey：记忆键；有值时点击开合会写回，重渲染 / 切会话 / 刷新后还原。
function buildProcessFold(flow, timing, endKind, open, older, foldKey) {
  const st = processStats(flow);
  const kind = String(endKind || '');
  const hardFailed = END_FAIL_KINDS.includes(kind);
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
    + (END_STOP_KINDS.includes(kind) ? ' stopped' : '')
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
    title: titleText, status: foldStatusText(kind, failed, false, recovered), summary: summaryText, events: eventsText,
  });
  const head = parts.head;
  parts.meta.textContent = recovered
    ? flowMetaText({ steps: st.steps, think: st.think, failed: 0 })
    : flowMetaText(st);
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
    if (next && window.__chatReach && typeof window.__chatReach.markExpand === 'function') {
      try { window.__chatReach.markExpand(wrap); } catch (e) { /* 忽略 */ }
    }
    if (next && typeof pauseProcessFollow === 'function') pauseProcessFollow(wrap);
    if (next && typeof syncRunSheet === 'function') syncRunSheet(wrap, true);
    foldTransition(wrap, body, next, {
      cls: 'collapsed', ms: 180,
      done: () => { if (!next && typeof syncRunSheet === 'function') syncRunSheet(wrap, false); },
    });
    if (next) expandFoldSteps(body);
    head.setAttribute('aria-expanded', next ? 'true' : 'false');
    syncFoldAria(wrap);
    // 收起时如果焦点在体内，移回折叠头，避免焦点留在 display:none 的内容里
    if (!next && document.activeElement && body.contains(document.activeElement)) head.focus();
    if (foldKey) foldMemSet(foldKey, next);
  };
  wrap._foldKey = foldKey || '';
  head.onclick = () => toggle(true);
  makeClickable(head, () => toggle(false), '展开 / 收起过程');
  head.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
  syncFoldAria(wrap);
  observeProcessFold(wrap);
  if (flow && typeof renderRunPhasesFromFlow === 'function') {
    try { renderRunPhasesFromFlow(wrap, flow); } catch (e) { /* 阶段推导失败不影响折叠 */ }
  }
  return wrap;
}
/* ============================================================
   Run Envelope：把计划卡 / 过程头 / 目录收成一条运行容器
   ------------------------------------------------------------
   - 计划卡移入抽屉首部，不再在答案前单独占一张卡；
   - 折叠头第二行渲染阶段 Stepper（优先计划步骤 / 里程碑，其次工具语义）；
   - 展开后提供过滤芯片（全部 / 思考 / 工具 / 异常）与「跳到正文」；
   - 兼容既有 .process-fold / .plan-card / .md-toc DOM 与测试。
   ============================================================ */
function runPhaseCountLabel(n) {
  return n ? ' · ' + n + ' 项' : '';
}
function runPhaseMark(status) {
  if (status === 'done') return { mark: '✓', cls: '' };
  if (status === 'blocked' || status === 'failed' || status === 'warn') {
    return { mark: '!', cls: 'amber' };
  }
  if (status === 'doing' || status === 'current') return { mark: '●', cls: 'current' };
  return { mark: '○', cls: 'pending' };
}
function shortPhaseLabel(textIn) {
  const t = String(textIn || '').trim();
  if (!t) return '步骤';
  if (/记忆|memory/i.test(t)) return '记忆';
  if (/复现|定位|排查|诊断|规划|拆解|分析/.test(t)) return '定位';
  if (/修复|修改|实现|编写|写入|重构|调整|替换|补全|更新/.test(t)) return '修改';
  if (/交付|总结|汇报|报告|整理/.test(t)) return '交付';
  if (/运行|测试|验证|回归|pytest|单测|验收/.test(t)) return '验证';
  if (/读取|搜索|查找|浏览|扫描|收集|检索/.test(t)) return '读取';
  return clipText(t, 8);
}
function runPhasesFromPlan(plan) {
  if (!plan || typeof plan !== 'object') return [];
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  const ms = Array.isArray(plan.milestones) ? plan.milestones : [];
  if (ms.length) {
    return ms.map((m) => {
      const ss = steps.filter((s) => s && String(s.milestone || '') === String(m.id || ''));
      const done = ss.length && ss.every((s) => s.status === 'done');
      const doing = ss.some((s) => s.status === 'doing');
      const blocked = ss.some((s) => s.status === 'blocked');
      const st = done ? 'done' : (blocked ? 'blocked' : (doing ? 'doing' : 'pending'));
      const pm = runPhaseMark(st);
      return { label: String(m.title || m.id || '阶段'), mark: pm.mark, cls: pm.cls, count: ss.length };
    });
  }
  const groups = [];
  steps.forEach((s, i) => {
    const full = String((s && s.text) || ('步骤 ' + (i + 1)));
    const label = shortPhaseLabel(full);
    const st = String((s && s.status) || 'pending');
    const last = groups[groups.length - 1];
    if (last && last.label === label) {
      last.statuses.push(st);
      last.count += 1;
    } else {
      groups.push({ label: label, statuses: [st], count: 1, tip: full });
    }
  });
  return groups.map((g) => {
    let st = 'pending';
    if (g.statuses.some((x) => x === 'blocked')) st = 'blocked';
    else if (g.statuses.some((x) => x === 'doing')) st = 'doing';
    else if (g.statuses.every((x) => x === 'done')) st = 'done';
    const pm = runPhaseMark(st);
    return { label: g.label, mark: pm.mark, cls: pm.cls, count: g.count, tip: g.tip };
  });
}
function runPhasesFromMeta(meta) {
  if (!meta || typeof meta !== 'object' || !Array.isArray(meta.phases)) return [];
  return meta.phases.slice(0, 12).map((ph) => {
    const st = String((ph && ph.status) || 'done');
    const pm = runPhaseMark(st === 'warn' ? 'warn' : st);
    return {
      label: shortPhaseLabel(String((ph && (ph.title || ph.id)) || '阶段')), mark: pm.mark, cls: pm.cls,
      count: Number((ph && ph.steps) || 0) || 0,
    };
  });
}
function runPhaseCategory(name) {
  const n = String(name || '').toLowerCase();
  if (!n) return '执行';
  if (/skill|skill_read/.test(n)) return 'Skill';
  if (/^memory/.test(n)) return '记忆';
  if (/^(read|read_file|read_files|list|list_dir|glob|grep|search|find|fetch|web|explore|codeindex|repomap|lsp|note\.|doc\.)/.test(n)) {
    return '读取';
  }
  if (/^(edit|write|write_file|multi_edit|make_dir|create|delete|move|rename|copy|patch|apply|note\.)/.test(n)) return '修改';
  if (/^(run|run_command|terminal|exec|bash|code|test|check|check_code|acceptance|verify|render|preview)/.test(n)) {
    return '验证';
  }
  return '执行';
}
/* 纯 DOM 推导阶段：计划未到达 / 旧消息没有 plan 时的退路。 */
function runPhasesFromFlow(flow, running) {
  if (!flow) return [];
  const out = [];
  let seenEdit = false;
  const push = (label, status) => {
    let p = null;
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if (out[i].label === label) { p = out[i]; break; }
    }
    if (!p) {
      p = { label: label, mark: '✓', cls: '', count: 0, failed: false };
      out.push(p);
    }
    if (status === 'fail') p.failed = true;
    return p;
  };
  const addTool = (name, failed) => {
    let cat = runPhaseCategory(name);
    const low = String(name || '').toLowerCase();
    if (cat === '修改') seenEdit = true;
    if (cat === '验证' && !seenEdit && /^(run|run_command|terminal|exec|bash|test|check|check_code)$/.test(low)) cat = '定位';
    const p = push(cat);
    p.count += 1;
    if (failed) p.failed = true;
  };
  Array.from(flow.children || []).forEach((el) => {
    if (!el || !el.classList) return;
    if (el.classList.contains('step-node') || el.classList.contains('run-tools')) return;
    if (el.classList.contains('think') || el.classList.contains('proc-text')) {
      if (!out.length) push('规划');
      return;
    }
    if (el.classList.contains('tool-card')) {
      const name = String(el._toolName || '') || String((el.querySelector('.tool-name') || {}).textContent || '');
      addTool(name, el.classList.contains('failed') || el.classList.contains('timed-out'));
      return;
    }
    if (el.classList.contains('tool-group')) {
      el.querySelectorAll('.tool-card').forEach((c) => {
        const name = String(c._toolName || '') || String((c.querySelector('.tool-name') || {}).textContent || '');
        addTool(name, c.classList.contains('failed') || c.classList.contains('timed-out'));
      });
      return;
    }
    if (el.classList.contains('skcard')) { const p = push('Skill'); p.count += 1; return; }
    if (el.classList.contains('subagent-card')) { const p = push('子代理'); p.count += 1; return; }
    if (el.classList.contains('explore-batch-card')) { const p = push('探索'); p.count += 1; return; }
    if (el.classList.contains('review-card')) { const p = push('复核'); p.count += 1; return; }
  });
  if (!out.length) return [];
  out.forEach((p, i) => {
    if (p.failed) { p.mark = '!'; p.cls = 'amber'; return; }
    if (running && i === out.length - 1) { p.mark = '●'; p.cls = 'current'; return; }
    p.mark = '✓'; p.cls = '';
  });
  return out;
}
function renderRunPhases(wrap, phases) {
  if (!wrap) return;
  const host = wrap.querySelector('.run-phases');
  if (!host) return;
  host.innerHTML = '';
  const list = Array.isArray(phases) ? phases.filter((p) => p && p.label) : [];
  if (!list.length) {
    wrap.classList.remove('has-phases');
    host.setAttribute('aria-hidden', 'true');
    syncFoldAria(wrap);
    return;
  }
  wrap.classList.add('has-phases');
  host.removeAttribute('aria-hidden');
  list.forEach((p, i) => {
    if (i) {
      const line = document.createElement('span');
      line.className = 'phase-connector';
      line.setAttribute('aria-hidden', 'true');
      host.appendChild(line);
    }
    const step = document.createElement('span');
    step.className = 'phase-step' + (p.cls ? ' ' + p.cls : '');
    step.title = p.label + runPhaseCountLabel(p.count || 0)
      + (p.tip && p.tip !== p.label ? ' · ' + p.tip : '');
    const mark = document.createElement('span');
    mark.className = 'mark';
    mark.textContent = p.mark || '✓';
    const txt = document.createElement('span');
    txt.className = 'phase-label';
    txt.textContent = clipText(String(p.label || ''), 18);
    step.appendChild(mark);
    step.appendChild(txt);
    host.appendChild(step);
  });
  syncFoldAria(wrap);
}
function renderRunPhasesFromFlow(wrap, flow) {
  if (!wrap || !flow) return [];
  const phases = runPhasesFromFlow(flow, wrap.classList.contains('running'));
  renderRunPhases(wrap, phases);
  return phases;
}
/* 时间线阶段：按统一阶段模型分组（Header 与时间线共用同一套 phases）。 */
function timelinePhaseCategory(el) {
  if (!el || !el.classList) return '';
  if (el.classList.contains('review-card')) return '复核';
  if (el.classList.contains('skcard')) return 'Skill';
  if (el.classList.contains('subagent-card')) return '子代理';
  if (el.classList.contains('explore-batch-card')) return '探索';
  if (el.classList.contains('tool-card')) return runPhaseCategory(String(el._toolName || ''));
  if (el.classList.contains('tool-group')) {
    const card = el.querySelector('.tool-card');
    return card ? runPhaseCategory(String(card._toolName || '')) : '';
  }
  if (el.classList.contains('think') || el.classList.contains('proc-text')) return '';
  return '';
}
/* 节点语义桶：把类别收敛到 5 个桶，便于和自由命名的里程碑标题对齐。 */
function categoryBucket(cat) {
  const c = String(cat || '');
  if (!c) return '';
  if (c === '记忆') return 'mem';
  if (c === 'Skill' || c === '子代理' || c === '探索') return 'aux';
  if (c === '验证' || c === '复核') return 'verify';
  if (c === '修改') return 'edit';
  if (c === '读取' || c === '定位') return 'read';
  return '';
}
/* 阶段标题语义桶：兼容「定位 / 修改 / 验证」这类短标签，也兼容自由命名的里程碑标题。 */
function phaseBucketOfLabel(label) {
  const t = String(label || '').trim();
  // 先看开头的动作词：「取证：…真实实现…」应按取证算读取，而不是被句中「实现」带偏
  if (/^(?:Skill|子代理|探索)/i.test(t)) return 'aux';
  if (/^记忆/.test(t)) return 'mem';
  if (/^(?:验证|复核|测试|回归|验收|收尾|交付|核验|复查|检查|审计|总结|汇报|报告|整理|清单|建议)/.test(t)) return 'verify';
  if (/^(?:修改|实现|编写|写入|重构|调整|替换|补全|更新|修复|改造|构建|开发|制作|生成|设计|产出|撰写|清理|恢复|优化|编辑|批次|执行|落地)/.test(t)) return 'edit';
  if (/^(?:取证|定位|规划|读取|分析|排查|诊断|调研|研究|参考|对标|了解|探明|核对|梳理|摸清|收集|检索)/.test(t)) return 'read';
  if (/Skill|子代理|探索/i.test(t)) return 'aux';
  if (/记忆|沉淀/.test(t)) return 'mem';
  if (/验证|复核|测试|回归|验收|收尾|交付|核验|复查|检查|审计|总结|汇报|报告|清单|建议|整理/.test(t)) return 'verify';
  if (/修改|实现|编写|写入|重构|调整|替换|补全|更新|修复|改造|构建|开发|制作|生成|设计|产出|撰写|方案|落地|批次|清理|恢复|令牌|优化|编辑|执行/.test(t)) return 'edit';
  if (/定位|规划|读取|取证|摸清|调研|研究|参考|对标|分析|排查|诊断|探索|收集|检索|浏览|查找|扫描|了解|现状|探明|核对/.test(t)) return 'read';
  return '';
}
/* 纯函数：把节点类别按时间顺序分配到时序阶段，返回与 cats 等长的阶段下标数组。
   - 节点类别经语义桶对齐阶段标题（短标签与自由命名里程碑都支持）；
   - 同一语义桶对应多个阶段时，只按开头连续同类块、按计划步骤数切分；
   - 后续阶段尚未分完且后面确有同类节点时，超前节点先留在当前阶段；
   - 思考 / 旁白等无类别节点跟随当前阶段。 */
function assignTimelinePhaseGroups(cats, phases) {
  const list = Array.isArray(cats) ? cats : [];
  const plist = Array.isArray(phases) ? phases : [];
  const out = list.map(() => 0);
  if (!list.length || !plist.length) return out;
  const phaseBuckets = plist.map((p) => phaseBucketOfLabel(p && p.label));
  const bucketPhases = Object.create(null);
  phaseBuckets.forEach((b, i) => {
    if (b) (bucketPhases[b] = bucketPhases[b] || []).push(i);
  });
  const nodeBuckets = list.map(categoryBucket);
  const bucketTotals = Object.create(null);
  nodeBuckets.forEach((b) => { if (b) bucketTotals[b] = (bucketTotals[b] || 0) + 1; });
  // 首次连续块长度：同桶多阶段（如「取证 / 参考」都偏读取）只按开头这段同类节点切分，
  // 避免把后半程穿插的复查读取也算进第一阶段配额。
  const firstBlockCount = (b) => {
    let started = false;
    let n = 0;
    for (let i = 0; i < nodeBuckets.length; i += 1) {
      const nb = nodeBuckets[i];
      if (!nb) continue;
      if (nb === b) { started = true; n += 1; continue; }
      if (started) break;
    }
    return n;
  };
  const bucketSeq = Object.create(null);
  Object.keys(bucketPhases).forEach((b) => {
    const idxs = bucketPhases[b];
    const total = idxs.length > 1 ? firstBlockCount(b) : bucketTotals[b];
    if (!total) return;
    const weights = idxs.map((i) => Math.max(1, Number(plist[i] && plist[i].count) || 1));
    const sum = weights.reduce((x, y) => x + y, 0);
    const seq = [];
    let used = 0;
    idxs.forEach((pi, k) => {
      const quota = k === idxs.length - 1
        ? total - used
        : Math.max(1, Math.round(total * weights[k] / sum));
      for (let n = 0; n < quota && used < total; n += 1) { seq.push(pi); used += 1; }
    });
    while (seq.length < total) seq.push(idxs[idxs.length - 1]);
    bucketSeq[b] = seq;
  });
  const bucketUsed = Object.create(null);
  // [cur, target) 之间还有没分完的阶段且后面确实还有对应节点 → 先留在当前阶段（等当前阶段干完再前进）
  const shouldDefer = (fromJ, cur, target, b) => {
    if (cur < 0 || target <= cur) return false;
    for (let p = cur; p < target; p += 1) {
      const pb = phaseBuckets[p];
      if (!pb || pb === b) continue;
      const seq = bucketSeq[pb];
      if (!seq || (bucketUsed[pb] || 0) >= seq.length) continue;
      for (let k = fromJ + 1; k < nodeBuckets.length; k += 1) {
        if (nodeBuckets[k] === pb) return true;
      }
    }
    return false;
  };
  let current = -1;
  list.forEach((_, j) => {
    const b = nodeBuckets[j];
    let idx;
    if (b && bucketSeq[b] && bucketSeq[b].length) {
      const k = bucketUsed[b] || 0;
      const target = bucketSeq[b][Math.min(k, bucketSeq[b].length - 1)];
      if (shouldDefer(j, current, target, b)) {
        idx = current;
      } else {
        idx = target;
        bucketUsed[b] = k + 1;
      }
    } else {
      idx = current < 0 ? 0 : current;
    }
    if (current >= 0 && idx < current) idx = current;
    idx = Math.max(0, Math.min(plist.length - 1, idx));
    out[j] = idx;
    current = idx;
  });
  return out;
}
/* 并行批次标记：连续同一 step 的工具卡标注「并行 · N」。 */
function markParallelTools(flow) {
  if (!flow) return;
  flow.querySelectorAll('.parallel-tag').forEach((n) => n.remove());
  const seq = Array.from(flow.children || []);
  let i = 0;
  while (i < seq.length) {
    const el = seq[i];
    const step = el && el.classList && el.classList.contains('tool-card')
      ? String(el.dataset.step || '') : '';
    if (!step) { i += 1; continue; }
    let j = i + 1;
    while (j < seq.length) {
      const nx = seq[j];
      if (nx && nx.classList && nx.classList.contains('tool-card') && String(nx.dataset.step || '') === step) j += 1;
      else break;
    }
    const count = j - i;
    if (count >= 2) {
      for (let k = i; k < j; k += 1) {
        const card = seq[k];
        const head = card.querySelector('.tool-head');
        if (!head) continue;
        const line = card.querySelector('.tool-line') || head;
        const tag = document.createElement('span');
        tag.className = 'parallel-tag';
        tag.textContent = '并行 · ' + count;
        const before = line.querySelector('.tool-state');
        line.insertBefore(tag, before || null);
        card.classList.add('is-parallel');
      }
    }
    i = j;
  }
}
/* 时间戳统一成相对本轮起点的 mm:ss（与 05 方案一致，不再显示墙上时间）。 */
function normalizeProcTimes(flow) {
  if (!flow) return;
  const spans = Array.from(flow.querySelectorAll('.proc-ts'));
  let base = Infinity;
  spans.forEach((s) => {
    const ts = Number(s.dataset && s.dataset.ts);
    if (Number.isFinite(ts) && ts > 0) base = Math.min(base, ts);
  });
  if (!Number.isFinite(base)) return;
  spans.forEach((s) => {
    const ts = Number(s.dataset && s.dataset.ts);
    if (!Number.isFinite(ts) || ts <= 0) return;
    const sec = Math.max(0, Math.round(ts - base));
    const m = Math.floor(sec / 60);
    const r = sec % 60;
    s.textContent = String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
  });
}
/* 时间线阶段分组与阶段头：编号 + 短标题 + 项数 + 耗时 + 依赖提示；只做分组标签，不折叠。 */
function enhanceTimelinePhases(wrap, plan, phasesIn) {
  if (!wrap) return;
  const flow = wrap.querySelector('.chat-flow');
  if (!flow) return;
  let phases = Array.isArray(phasesIn) ? phasesIn.filter((p) => p && p.label) : [];
  if (!phases.length && plan && Array.isArray(plan.steps) && plan.steps.length) phases = runPhasesFromPlan(plan);
  if (!phases.length) phases = runPhasesFromFlow(flow, wrap.classList.contains('running'));
  if (!phases.length) return;
  // 清掉旧阶段头与旧版「步骤 N」分隔
  Array.from(flow.children || []).forEach((el) => {
    if (el && el.classList && el.classList.contains('step-node')) el.remove();
  });
  const nodes = Array.from(flow.children || []).filter((el) => el && el.classList
    && !el.classList.contains('run-tools') && !el.classList.contains('run-foot'));
  if (!nodes.length) return;
  const cats = [];
  let seenEdit = false;
  nodes.forEach((el) => {
    let cat = timelinePhaseCategory(el);
    if (cat === '修改') seenEdit = true;
    // 修改前的命令（复现 / 检查）归入定位阶段，不提前进入验证
    if (cat === '验证' && !seenEdit) {
      const holder = el.classList.contains('tool-card')
        ? el : (el.querySelector ? el.querySelector('.tool-card') : null);
      const nm = holder ? String(holder._toolName || '').toLowerCase() : '';
      if (/^(run|run_command|terminal|exec|bash|test|check|check_code)$/.test(nm)) cat = '定位';
    }
    cats.push(cat);
  });
  const assigned = assignTimelinePhaseGroups(cats, phases);
  const groups = phases.map(() => []);
  nodes.forEach((el, j) => {
    const idx = Math.max(0, Math.min(phases.length - 1, Number(assigned[j]) || 0));
    groups[idx].push(el);
  });
  const nonEmpty = groups.map((g, i) => ({ g, i })).filter((x) => x.g.length);
  if (!nonEmpty.length) return;
  let prevLabel = '';
  nonEmpty.forEach(({ g, i }, order) => {
    const ph = phases[i];
    const label = String(ph.label || ('阶段 ' + (i + 1)));
    // 阶段头只做分组标签（不可折叠）：展开过程即展示完整时间轴，
    // 只看工具 / 思考 / 异常统一交给顶部过滤横条切换。
    const header = document.createElement('div');
    header.className = 'step-node phase-head';
    const labelEl = document.createElement('span');
    labelEl.className = 'step-node-label';
    labelEl.setAttribute('role', 'heading');
    labelEl.setAttribute('aria-level', '3');
    const cls = String(ph.cls || '').trim();
    const mark = document.createElement('span');
    mark.className = 'tl-phase-mark' + (cls ? ' ' + cls : '');
    mark.textContent = String(order + 1);
    const title = document.createElement('span');
    title.className = 'tl-phase-title';
    title.textContent = label;
    title.title = label;
    const cnt = document.createElement('span');
    cnt.className = 'tl-phase-count';
    cnt.textContent = g.length + ' 步';
    labelEl.appendChild(mark);
    labelEl.appendChild(title);
    labelEl.appendChild(cnt);
    let ms = 0;
    g.forEach((el) => {
      if (el.classList.contains('tool-card')) ms += Number(el._toolMs) || 0;
      else if (el.querySelectorAll) {
        el.querySelectorAll('.tool-card').forEach((c2) => { ms += Number(c2._toolMs) || 0; });
      }
    });
    if (ms > 0) {
      const tm = document.createElement('span');
      tm.className = 'tl-phase-time';
      tm.textContent = (typeof workDuration === 'function')
        ? workDuration(ms) : Math.max(1, Math.round(ms / 1000)) + ' 秒';
      labelEl.appendChild(tm);
    }
    if (order > 0 && prevLabel) {
      const dep = document.createElement('span');
      dep.className = 'tl-phase-dep';
      dep.textContent = '承接：' + prevLabel + '结果';
      labelEl.appendChild(dep);
    }
    header.appendChild(labelEl);
    flow.insertBefore(header, g[0]);
    prevLabel = label;
  });
  markParallelTools(flow);
  normalizeProcTimes(flow);
}
function applyRunFilter(fold, kind) {
  const flow = fold && fold.querySelector('.chat-flow');
  if (!flow) return;
  const body = fold.querySelector('.process-fold-body');
  const chat = (typeof chatBox === 'function') ? chatBox() : null;
  const keepBody = body ? body.scrollTop : 0;
  const keepChat = chat ? chat.scrollTop : null;
  const k = String(kind || 'all');
  const children = Array.from(flow.children || []);
  children.forEach((el) => {
    if (!el || !el.classList) return;
    if (el.classList.contains('step-node')) {
      el.classList.remove('run-filter-hidden');
      return;
    }
    // 过滤栏 / 底部跳转条是过程查看器的 UI，不是可过滤的步骤内容。
    // 流式过程中 body 与 .chat-flow 是同一元素，不跳过会把横栏自己隐藏掉（切到「思考」后消失）。
    if (el.classList.contains('run-tools') || el.classList.contains('run-foot')) {
      el.classList.remove('run-filter-hidden');
      return;
    }
    let show = true;
    if (k === 'think') {
      show = el.classList.contains('think');
    } else if (k === 'tool') {
      show = el.classList.contains('tool-card') || el.classList.contains('skcard')
        || el.classList.contains('subagent-card') || el.classList.contains('explore-batch-card')
        || el.classList.contains('review-card') || el.classList.contains('tool-group');
    } else if (k === 'error') {
      show = el.classList.contains('failed') || el.classList.contains('timed-out')
        || Boolean(el.querySelector && el.querySelector('.tool-card.failed, .tool-card.timed-out, .subagent-row.fail, .review-card.fail'));
    }
    el.classList.toggle('run-filter-hidden', !show);
  });
  // 阶段头跟着过滤：只保留下面仍有可见节点的阶段（保留路径上下文，不留下空阶段）
  children.forEach((el, idx) => {
    if (!el || !el.classList || !el.classList.contains('step-node')) return;
    let hasVisible = false;
    for (let j = idx + 1; j < children.length; j += 1) {
      const s = children[j];
      if (!s || !s.classList) continue;
      if (s.classList.contains('step-node')) break;
      if (s.classList.contains('run-filter-hidden') || s.classList.contains('run-foot')
        || s.classList.contains('run-tools')) continue;
      hasVisible = true;
      break;
    }
    el.classList.toggle('run-filter-hidden', !hasVisible);
  });
  // 过滤切换后恢复原滚动位置，避免长过程体被浏览器 clamp 到别处
  const restore = () => {
    if (body) body.scrollTop = Math.min(keepBody, Math.max(0, body.scrollHeight - body.clientHeight));
    if (chat && keepChat != null) chat.scrollTop = Math.min(keepChat, Math.max(0, chat.scrollHeight - chat.clientHeight));
  };
  restore();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
}
function jumpToRunAnswer(row, fold) {
  const secs = (row && Array.isArray(row._secs)) ? row._secs : [];
  const target = secs.find((el) => el && el.isConnected)
    || (fold && fold.parentNode && fold.parentNode.querySelector('.content:not(.proc-text)'));
  if (!target) return;
  try { target.scrollIntoView({ block: 'start', behavior: GM_SMOOTH }); }
  catch (e) { target.scrollIntoView(); }
}
function updateRunToolbarCounts(fold) {
  const bar = fold && fold.querySelector('.run-tools');
  const flow = fold && fold.querySelector('.chat-flow');
  if (!bar || !flow) return;
  const counts = { all: 0, think: 0, tool: 0, error: 0 };
  Array.from(flow.children || []).forEach((el) => {
    if (!el || !el.classList) return;
    if (el.classList.contains('step-node') || el.classList.contains('run-foot')
        || el.classList.contains('run-tools')) return;
    if (el.classList.contains('proc-text')) {
      counts.all += 1;
      return;
    }
    if (el.classList.contains('think')) {
      counts.think += 1;
      counts.all += 1;
      return;
    }
    if (el.classList.contains('tool-card') || el.classList.contains('skcard')
        || el.classList.contains('subagent-card') || el.classList.contains('explore-batch-card')
        || el.classList.contains('review-card')) {
      counts.tool += 1;
      counts.all += 1;
      if (el.classList.contains('failed') || el.classList.contains('timed-out')
          || (el.querySelector && el.querySelector('.failed, .timed-out, .subagent-row.fail, .review-card.fail'))) {
        counts.error += 1;
      }
    }
  });
  const names = { all: '全部', think: '思考', tool: '工具', error: '异常' };
  bar.querySelectorAll('.run-filter-btn').forEach((b) => {
    const k = b.dataset.runFilter || 'all';
    const n = counts[k] || 0;
    b.textContent = (names[k] || k) + (n ? ' ' + n : '');
  });
}
function ensureRunFoot(row, fold, phases, meta, steps) {
  const body = fold && fold.querySelector('.process-fold-body');
  const flow = fold && fold.querySelector('.chat-flow');
  if (!body || !flow) return;
  let foot = null;
  for (let i = 0; i < body.children.length; i += 1) {
    if (body.children[i].classList && body.children[i].classList.contains('run-foot')) {
      foot = body.children[i];
      break;
    }
  }
  if (!foot) {
    foot = document.createElement('div');
    foot.className = 'run-foot';
    body.appendChild(foot);
  }
  const toolEls = flow.querySelectorAll('.tool-card, .skcard, .subagent-card, .explore-batch-card');
  const toolSteps = toolEls.length;
  const thinkSteps = flow.querySelectorAll('.think').length;
  const failed = flow.querySelectorAll('.tool-card.failed, .tool-card.timed-out').length;
  const recovered = fold.classList.contains('has-recovered');
  const phaseCount = Array.isArray(phases) ? phases.length : 0;
  let text = '工具步骤 ' + toolSteps + ' · 思考 ' + thinkSteps;
  if (phaseCount) text += ' · ' + phaseCount + ' 个阶段';
  if (failed) text += ' · ' + failed + ' 步失败' + (recovered ? '已恢复' : '');
  text += ' · 可随时查看回答';
  foot.innerHTML = '';
  const span = document.createElement('span');
  span.className = 'run-foot-text';
  span.textContent = text;
  foot.appendChild(span);
}
/* 头部一行变更摘要：只给出文件数 / 增删行数，完整产物列表在答案尾部 L3 证据区。 */
function rowChangeInfo(row, meta) {
  let files = 0;
  let adds = 0;
  let dels = 0;
  let hasStats = false;
  const seen = new Set();
  if (row && Array.isArray(row._tools) && typeof ideChangedGroupsFromTools === 'function') {
    const groups = ideChangedGroupsFromTools(row._tools) || [];
    groups.forEach((g) => {
      if (!g) return;
      if (g.path) seen.add(String(g.path));
      adds += Number(g.adds) || 0;
      dels += Number(g.dels) || 0;
    });
    files = seen.size;
    hasStats = files > 0;
  }
  if (!files && row && typeof state !== 'undefined' && state && Array.isArray(state.changeCards)) {
    const c = state.changeCards.find((x) => x && x.row === row);
    if (c) {
      (c.items || []).forEach((it) => {
        if (!it || !it.path) return;
        seen.add(String(it.path));
        adds += Number(it.adds) || 0;
        dels += Number(it.dels) || 0;
      });
      files = seen.size;
      hasStats = files > 0;
    }
  }
  if (!files && meta && Array.isArray(meta.artifacts)) {
    meta.artifacts.forEach((a) => { if (a && a.path) seen.add(String(a.path)); });
    files = seen.size;
  }
  if (!files) return null;
  return { files: files, adds: adds, dels: dels, hasStats: hasStats };
}
function jumpToRunEvidence(row) {
  const wrap = row && row._wrap;
  if (!wrap) return;
  const footer = wrap.querySelector('.run-footer');
  const details = wrap.querySelector('.run-footer .rf-evidence');
  const rowCard = wrap.querySelector('.run-footer .files-changed');
  const review = wrap.querySelector('.run-footer .review-card');
  if (!footer) return;
  // 改动文件在 C 区折叠体里：先展开证据区
  if (rowCard && details && details.hidden === false) details.open = true;
  if (rowCard) {
    let collapsed = false;
    if (rowCard.classList.contains('collapsed')) {
      const head = rowCard.querySelector('.fc-head');
      if (head) { head.click(); collapsed = true; }
    }
    if (collapsed) setTimeout(() => centerInScrollers(rowCard), 200);
    else centerInScrollers(rowCard);
    return;
  }
  // 复核卡：未通过时在 B 区详情里，先展开复核详情；通过时在 C 区，先展开证据区
  if (review) {
    if (details && review.closest('.rf-evidence')) details.open = true;
    if (review.closest('.rf-attention')) {
      row._rfBOpen = true;
      if (typeof refreshRunFooter === 'function') refreshRunFooter(row);
    }
    let collapsed = false;
    if (review.classList.contains('collapsed')) {
      const head = review.querySelector('.review-head');
      if (head) { head.click(); collapsed = true; }
    }
    if (collapsed) setTimeout(() => centerInScrollers(review), 200);
    else centerInScrollers(review);
    return;
  }
  centerInScrollers(footer);
}
function renderRunChangeSummary(fold, row, meta) {
  const host = fold && fold.querySelector('.run-phases');
  if (!host) return;
  const old = host.querySelector('.run-change');
  if (old) old.remove();
  const info = rowChangeInfo(row, meta);
  if (!info) return;
  const text = '改动 ' + info.files + ' 文件'
    + (info.hasStats ? ' +' + info.adds + ' −' + info.dels : '');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'run-change';
  btn.textContent = text;
  btn.title = '查看改动与产物';
  btn.setAttribute('aria-label', text + '，点击查看改动与产物');
  btn.onclick = (e) => { e.stopPropagation(); jumpToRunEvidence(row); };
  host.appendChild(btn);
}
function renderRunPhaseSummary(fold, row, meta) {
  const host = fold && fold.querySelector('.run-phases');
  if (!host) return;
  host.querySelectorAll('.phase-summary').forEach((n) => n.remove());
  const flow = fold.querySelector('.chat-flow');
  const failCount = flow
    ? flow.querySelectorAll('.tool-card.failed, .tool-card.timed-out').length : 0;
  const recovered = fold.classList.contains('has-recovered');
  if (recovered && failCount) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'phase-summary warn';
    btn.textContent = '失败 ' + failCount + ' 步 · 已恢复';
    btn.title = '展开并定位到第一个失败步骤';
    btn.setAttribute('aria-label', '查看失败步骤：失败 ' + failCount + ' 步，已恢复');
    btn.onclick = (e) => {
      e.stopPropagation();
      jumpToFoldFailure(fold, fold.querySelector('.process-fold-body'));
    };
    host.appendChild(btn);
  }
  const reps = (row && Array.isArray(row._acceptanceReports)) ? row._acceptanceReports.filter(Boolean) : [];
  const latest = reps.length ? reps[reps.length - 1] : null;
  const crit = latest && Array.isArray(latest.criteria)
    ? latest.criteria.filter((c) => c && typeof c === 'object') : [];
  const total = crit.length;
  const okCount = crit.filter((c) => !!c.passed).length;
  const metaReviews = meta && meta.reviews && typeof meta.reviews === 'object' ? meta.reviews : null;
  const count = Number(metaReviews && metaReviews.count) || reps.length;
  let passed = null;
  if (latest && typeof latest.passed === 'boolean') passed = !!latest.passed;
  else if (metaReviews && typeof metaReviews.passed === 'boolean') passed = metaReviews.passed;
  else if (reps.length) passed = reps.every((r) => r && r.passed !== false);
  if (!count && passed === null && !total) return;
  const span = document.createElement('span');
  span.className = 'phase-summary review-summary' + (passed === false ? ' fail' : '');
  if (total > 0) {
    span.textContent = '复核 ' + okCount + '/' + total + ' ' + (passed === false ? '未通过' : '通过');
    span.title = '共复核 ' + (count || 1) + ' 次 · 最新 ' + total + ' 项检查中 ' + okCount + ' 项通过';
  } else {
    span.textContent = (passed === false ? '复核未通过' : '复核通过')
      + (count ? ' · ' + count + ' 次' : '');
  }
  host.appendChild(span);
}
/* 已恢复的失败：单个失败工具节点不再用红色（避免和「已完成」打架），统一改为琥珀色。 */
function applyRecoveredToolStyle(fold) {
  if (!fold) return;
  const recovered = fold.classList.contains('has-recovered');
  fold.querySelectorAll('.chat-flow .tool-card.failed, .chat-flow .tool-card.timed-out').forEach((card) => {
    card.classList.toggle('recovered-tool', recovered);
    const st = card.querySelector('.tool-state');
    if (!st) return;
    if (recovered) {
      if (!/已恢复/.test(st.textContent)) st.textContent = '失败 · 已恢复';
    } else if (/已恢复/.test(st.textContent)) {
      st.textContent = '失败';
    }
  });
}
function syncRunMetaLine(fold) {
  if (!fold) return;
  const meta = fold.querySelector('.process-fold-meta');
  const flow = fold.querySelector('.chat-flow');
  if (!meta || !flow) return;
  const st = processStats(flow);
  const recovered = fold.classList.contains('has-recovered');
  meta.textContent = recovered ? (st.steps ? st.steps + ' 步' : '') : flowMetaText(st);
}
function ensureRunTools(row, fold) {
  if (!fold) return;
  const body = fold.querySelector('.process-fold-body');
  const flow = fold.querySelector('.chat-flow');
  if (!body || !flow) return;
  let bar = null;
  for (let i = 0; i < body.children.length; i += 1) {
    if (body.children[i].classList && body.children[i].classList.contains('run-tools')) {
      bar = body.children[i];
      break;
    }
  }
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'run-tools';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', '过程筛选');
    const label = document.createElement('span');
    label.className = 'run-filter-label';
    label.textContent = '过程筛选';
    bar.appendChild(label);
    const defs = [['all', '全部'], ['think', '思考'], ['tool', '工具'], ['error', '异常']];
    defs.forEach(([kind, text], idx) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'run-filter-btn' + (idx === 0 ? ' active' : '');
      b.dataset.runFilter = kind;
      b.setAttribute('aria-pressed', idx === 0 ? 'true' : 'false');
      b.textContent = text;
      b.onclick = () => {
        bar.querySelectorAll('.run-filter-btn').forEach((x) => {
          const on = x === b;
          x.classList.toggle('active', on);
          x.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        applyRunFilter(fold, kind);
      };
      bar.appendChild(b);
    });
    const spacer = document.createElement('span');
    spacer.className = 'run-tools-spacer';
    bar.appendChild(spacer);
    const jump = document.createElement('button');
    jump.type = 'button';
    jump.className = 'run-jump';
    jump.textContent = '跳到回答 ↓';
    jump.setAttribute('aria-label', '跳到回答正文');
    jump.onclick = () => jumpToRunAnswer(row, fold);
    bar.appendChild(jump);
    body.insertBefore(bar, body.firstChild);
  }
}
/* ---------------- 移动端：展开过程 → 底部抽屉 ----------------
   只在窄屏接管展开态；桌面仍是内联抽屉。遮罩与锁滚动只在有抽屉打开时生效。 */
function isRunSheetViewport() {
  try { return window.matchMedia && window.matchMedia('(max-width: 640px)').matches; }
  catch (e) { return false; }
}
function setRunSheetSnap(fold, snap) {
  const body = fold && fold.querySelector('.process-fold-body');
  if (!body) return;
  const s = snap === 'full' ? 'full' : 'half';
  fold._sheetSnap = s;
  body.classList.toggle('is-tall', s === 'full');
  body.style.height = '';
  body.style.maxHeight = '';
}
/* 底部抽屉拖动条：支持上拉 / 下拉在两档（50% / 88%）间吸附，点击也可切换。 */
function bindRunSheetDrag(fold, handle, body) {
  if (handle._dragBound) return;
  handle._dragBound = true;
  let drag = null;
  let dragged = false;
  const vh = () => window.innerHeight || document.documentElement.clientHeight || 640;
  const onMove = (e) => {
    if (!drag) return;
    const dy = drag.y - e.clientY;
    if (Math.abs(dy) > 4) dragged = true;
    const h = Math.max(vh() * 0.5, Math.min(vh() * 0.88, drag.h + dy));
    body.classList.add('is-dragging');
    body.classList.remove('is-tall');
    body.style.height = Math.round(h) + 'px';
    body.style.maxHeight = Math.round(vh() * 0.88) + 'px';
    if (e.cancelable) e.preventDefault();
  };
  const end = () => {
    if (!drag) return;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    body.classList.remove('is-dragging');
    const moved = dragged;
    const h = body.getBoundingClientRect().height;
    drag = null;
    dragged = false;
    if (moved) {
      setRunSheetSnap(fold, h >= vh() * 0.69 ? 'full' : 'half');
      handle._justDragged = true;
      setTimeout(() => { handle._justDragged = false; }, 60);
    }
  };
  handle.addEventListener('pointerdown', (e) => {
    if (e.target && e.target.closest && e.target.closest('.run-sheet-close')) return;
    if (e.button != null && e.button !== 0) return;
    drag = { y: e.clientY, h: body.getBoundingClientRect().height };
    dragged = false;
    try { handle.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  });
  const toggle = (e) => {
    if (handle._justDragged) return;
    if (e && e.target && e.target.closest && e.target.closest('.run-sheet-close')) return;
    setRunSheetSnap(fold, fold._sheetSnap === 'full' ? 'half' : 'full');
  };
  handle.addEventListener('click', toggle);
  handle.addEventListener('keydown', (e) => {
    if (e.target !== handle) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
  });
}
function ensureRunSheetChrome(fold) {
  const body = fold && fold.querySelector('.process-fold-body');
  if (!body || body.querySelector('.run-sheet-handle')) return;
  const handle = document.createElement('div');
  handle.className = 'run-sheet-handle';
  handle.setAttribute('tabindex', '0');
  handle.setAttribute('role', 'button');
  handle.setAttribute('aria-label', '拖动或点击切换过程抽屉高度');
  const bar = document.createElement('i');
  handle.appendChild(bar);
  const title = document.createElement('span');
  title.className = 'run-sheet-title';
  title.textContent = String((fold.querySelector('.process-fold-title') || {}).textContent || '执行过程');
  handle.appendChild(title);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'run-sheet-close';
  close.textContent = '收起';
  close.onclick = (e) => { e.stopPropagation(); closeRunSheet(fold); };
  handle.appendChild(close);
  body.insertBefore(handle, body.firstChild);
  bindRunSheetDrag(fold, handle, body);
}
function runSheetMask() {
  let mask = document.getElementById('run-sheet-mask');
  if (!mask) {
    mask = document.createElement('div');
    mask.id = 'run-sheet-mask';
    mask.className = 'run-sheet-mask';
    mask.onclick = () => {
      const open = document.querySelector('.process-fold.run-sheet-open');
      if (open) closeRunSheet(open);
    };
    document.body.appendChild(mask);
  }
  return mask;
}
function syncRunSheet(fold, open) {
  if (!fold) return;
  const should = !!open && isRunSheetViewport();
  if (should) {
    ensureRunSheetChrome(fold);
    runSheetMask();
    fold.classList.add('run-sheet-open');
    // 非模态底部抽屉：不锁主页面滚动，答案正文仍可在抽屉外滚动查看
    document.body.classList.add('has-run-sheet');
    const head = fold.querySelector('.process-fold-head');
    if (head) head.setAttribute('aria-expanded', 'true');
    const body = fold.querySelector('.process-fold-body');
    if (body) {
      body.setAttribute('role', 'dialog');
      body.setAttribute('aria-label', '执行过程');
      setRunSheetSnap(fold, fold._sheetSnap || 'half');
      const close = body.querySelector('.run-sheet-close');
      if (close) {
        try { close.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
      }
    }
  } else {
    fold.classList.remove('run-sheet-open');
    const body = fold.querySelector('.process-fold-body');
    if (body) {
      body.classList.remove('is-tall', 'is-dragging');
      body.style.height = '';
      body.style.maxHeight = '';
      body.removeAttribute('role');
      body.removeAttribute('aria-label');
    }
    if (!document.querySelector('.process-fold.run-sheet-open')) {
      document.body.classList.remove('has-run-sheet', 'run-sheet-lock');
    }
  }
}
function closeRunSheet(fold) {
  if (!fold) return;
  const body = fold.querySelector('.process-fold-body');
  const head = fold.querySelector('.process-fold-head');
  const finishClose = () => {
    if (fold._foldKey && typeof foldMemSet === 'function') foldMemSet(fold._foldKey, false);
    syncRunSheet(fold, false);
    if (head && head.isConnected) {
      try { head.focus({ preventScroll: true }); } catch (e) { head.focus(); }
    }
    syncFoldAria(fold);
  };
  if (body && !fold.classList.contains('collapsed')) {
    if (typeof foldTransition === 'function') {
      foldTransition(fold, body, false, { cls: 'collapsed', ms: 180, done: finishClose });
    } else {
      fold.classList.add('collapsed');
      finishClose();
    }
  } else {
    finishClose();
  }
  if (head) head.setAttribute('aria-expanded', 'false');
}
function closeRunSheets() {
  document.querySelectorAll('.process-fold.run-sheet-open').forEach((f) => {
    f.classList.remove('run-sheet-open');
  });
  const mask = document.getElementById('run-sheet-mask');
  if (mask) mask.remove();
  document.body.classList.remove('has-run-sheet', 'run-sheet-lock');
}
if (typeof window !== 'undefined' && !window.__runSheetEscBound) {
  window.__runSheetEscBound = true;
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const open = document.querySelector('.process-fold.run-sheet-open');
    if (!open) return;
    e.stopPropagation();
    closeRunSheet(open);
  }, true);
}
/* 纯计划消息（没有工具/过程块）：用同一套 Run Header 收住计划卡，避免答案前再出现独立卡片。
   流式过程中暂不建（后续工具流会创建真正的过程折叠），等 done 后再建。 */
function buildPlanOnlyFold(row, planCard, plan, meta) {
  const steps = Array.isArray(plan && plan.steps) ? plan.steps : [];
  const doneCount = steps.filter((s) => s && s.status === 'done').length;
  const allDone = steps.length > 0 && doneCount === steps.length;
  const doing = steps.some((s) => s && (s.status === 'doing' || s.status === 'blocked'));
  const wrap = document.createElement('div');
  wrap.className = 'process-fold collapsed plan-only'
    + (allDone ? ' done' : '') + (doing ? ' running' : '');
  wrap._foldKey = '';
  const parts = buildFoldHead({
    title: (meta && (meta.title || meta.goal)) || (plan && plan.goal) || '执行计划',
    status: allDone ? '已完成' : (doing ? '进行中' : '计划'), summary: '', events: '',
  });
  parts.head.setAttribute('aria-expanded', 'false');
  parts.meta.textContent = steps.length ? (doneCount + '/' + steps.length + ' 步') : '';
  const body = document.createElement('div');
  body.className = 'process-fold-body';
  const bodyId = 'pf-' + (++_foldSeq);
  body.id = bodyId;
  parts.head.setAttribute('aria-controls', bodyId);
  wrap.appendChild(parts.head);
  wrap.appendChild(body);
  let selGuard = false;
  parts.head.addEventListener('mousedown', () => { selGuard = foldSelectionActive(wrap); });
  const toggle = (fromClick) => {
    if (fromClick && selGuard) { selGuard = false; return; }
    selGuard = false;
    const next = !foldIsOpen(wrap, 'collapsed');
    if (next && typeof syncRunSheet === 'function') syncRunSheet(wrap, true);
    foldTransition(wrap, body, next, {
      cls: 'collapsed', ms: 180,
      done: () => { if (!next && typeof syncRunSheet === 'function') syncRunSheet(wrap, false); },
    });
    parts.head.setAttribute('aria-expanded', next ? 'true' : 'false');
    syncFoldAria(wrap);
    if (!next && document.activeElement && body.contains(document.activeElement)) parts.head.focus();
  };
  parts.head.onclick = () => toggle(true);
  if (typeof makeClickable === 'function') makeClickable(parts.head, () => toggle(false), '展开 / 收起执行计划');
  syncFoldAria(wrap);
  if (typeof observeProcessFold === 'function') observeProcessFold(wrap);
  return wrap;
}
/* 运行头挂哪条过程折叠：优先当前过程流；已脱离文档 / 收尾时把引用清空，
   取最后一条真实过程折叠（非 plan-only），别把运行头挂到继承计划留下的空占位上。 */
function pickRunEnvelopeFold(wrap, row) {
  if (row && row._flowWrap && row._flowWrap.isConnected) return row._flowWrap;
  const folds = wrap ? Array.from(wrap.querySelectorAll(':scope > .process-fold')) : [];
  for (let i = folds.length - 1; i >= 0; i -= 1) {
    if (!folds[i].classList.contains('plan-only')) return folds[i];
  }
  return folds.length ? folds[0] : null;
}
/* Build 完成后调用：把计划卡并入抽屉、填 Run Header 标题与阶段、挂过滤工具条。 */
function applyRunEnvelope(row, plan, runMeta) {
  if (!row || !row._wrap) return;
  const wrap = row._wrap;
  let fold = pickRunEnvelopeFold(wrap, row);
  // 真实过程折叠在场时，早先继承计划建的 plan-only 占位卡已无意义：摘掉，
  // 避免同一轮出现「假完成 4/4 步」+ 真实过程两张卡。
  if (fold && !fold.classList.contains('plan-only')) {
    wrap.querySelectorAll(':scope > .process-fold.plan-only').forEach((n) => {
      if (n !== fold) n.remove();
    });
  }
  const p = plan || row._plan || null;
  const meta = (runMeta && typeof runMeta === 'object') ? runMeta : (row._runMeta || null);
  if (meta) row._runMeta = meta;
  let planCard = (row._planCard && row._planCard.isConnected)
    ? row._planCard : wrap.querySelector('.plan-card');
  const streaming = row.dataset && row.dataset.live === '1' && !row._streamDone;
  // 收尾重排会移除实时过程折叠（计划卡可能随旧折叠一起被删）：有计划数据就重建一张，
  // 否则计划卡会在收尾后从消息里消失，直到切会话 / 刷新才回来。
  if (!planCard && p && Array.isArray(p.steps) && p.steps.length && typeof buildPlanCard === 'function') {
    planCard = buildPlanCard(p, true);
    row._planCard = planCard;
    wrap.appendChild(planCard);
  }
  if (!fold && !streaming && planCard && p && Array.isArray(p.steps) && p.steps.length) {
    fold = buildPlanOnlyFold(row, planCard, p, meta);
    // 先按计划卡原位置挂折叠，再由下方统一把卡片移进抽屉；
    // 若先移卡片再插入，fold 会成为 anchor 的祖先，insertBefore 会抛 HierarchyRequestError。
    if (planCard.parentNode === wrap) wrap.insertBefore(fold, planCard);
    else wrap.appendChild(fold);
    if (!row._flowWrap) row._flowWrap = fold;
    planCard = fold.querySelector('.plan-card') || planCard;
  }
  if (!fold) return;
  const flow = fold.querySelector('.chat-flow');
  const body = fold.querySelector('.process-fold-body');
  if (planCard && body && !body.contains(planCard)) {
    planCard.classList.add('plan-inline');
    body.insertBefore(planCard, body.firstChild);
  }
  if (meta && meta.title && String(meta.title).trim()) {
    fold._runTitle = clipText(String(meta.title).trim(), 44);
  } else if (meta && meta.goal && String(meta.goal).trim()) {
    fold._runTitle = clipText(String(meta.goal).trim(), 44);
  } else if (p && p.goal && String(p.goal).trim()) {
    fold._runTitle = clipText(String(p.goal).trim(), 44);
  } else if (!fold._runTitle) {
    const msg = wrap.closest && wrap.closest('.msg');
    const prev = msg && msg.previousElementSibling;
    const bubble = prev && prev.classList && prev.classList.contains('user')
      ? prev.querySelector('.bubble') : null;
    let task = bubble ? String(bubble.textContent || '').replace(/\s+/g, ' ').trim() : '';
    if (!task) {
      // 历史行在插入 DOM 之前就会调用这里：退回会话消息按 index 找上一条用户任务
      const idx = Number(msg && msg.dataset ? msg.dataset.idx : NaN);
      const sess = (typeof curSession === 'function') ? curSession() : null;
      const msgs = (sess && Array.isArray(sess.messages)) ? sess.messages : [];
      if (Number.isFinite(idx) && idx > 0) {
        for (let i = Math.min(idx - 1, msgs.length - 1); i >= 0; i -= 1) {
          if (msgs[i] && msgs[i].role === 'user') {
            task = String(msgs[i].content || '').replace(/\s+/g, ' ').trim();
            break;
          }
        }
      }
    }
    if (task) fold._runTitle = clipText(task, 44);
  }
  if (fold._runTitle) {
    const t = fold.querySelector('.process-fold-title');
    if (t) t.textContent = fold._runTitle;
  }
  let phases = runPhasesFromMeta(meta);
  if (!phases.length) phases = p ? runPhasesFromPlan(p) : [];
  if (!phases.length && flow) phases = runPhasesFromFlow(flow, fold.classList.contains('running'));
  renderRunPhases(fold, phases);
  applyRecoveredToolStyle(fold);
  syncRunMetaLine(fold);
  renderRunChangeSummary(fold, row, meta);
  renderRunPhaseSummary(fold, row, meta);
  enhanceTimelinePhases(fold, p, phases);
  ensureRunTools(row, fold);
  updateRunToolbarCounts(fold);
  // 重新应用当前过滤条件（阶段头重建后保持过滤态一致）
  const activeFilter = fold.querySelector('.run-tools .run-filter-btn.active');
  if (activeFilter) {
    const fk = String(activeFilter.dataset.runFilter || 'all');
    if (fk !== 'all') applyRunFilter(fold, fk);
  }
  ensureRunFoot(row, fold, phases, meta, null);
  syncFoldAria(fold);
}
