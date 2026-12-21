'use strict';
/* ============================================================
   输入框增强（L1 交互 + L2 AI 按需）
   L1（纯本地，< 10ms，不调模型）：
     清空按钮 / 实时反馈（字符数·提示）/ 历史补全 /
     `/` 指令菜单 / `#` 上下文引用 / 快捷键 /
     焦点管理 / 粘贴优化 / 无障碍（role+aria+纯键盘可达）
   L2（按需触发，走模型，见 improveInput）：
     AI 优化输入：轻改 / 翻译 / 深度具体化（含 trae 激进扩写）→ POST /api/compose
   ============================================================ */
const CMP_HISTORY_KEY = 'composer_history_v1';
const CMP_HISTORY_MAX = 50;
const CMP_POP_MAX = 20;            // 历史补全候选上限（超出在弹层内滚动）
const CMP_LONG_TEXT = 5000;        // 超过此字数提示「内容较长」
// 触屏 / 无精确指针：手机、平板等「主输入是手指」的设备。
// 只看媒体查询，不用 maxTouchPoints：带触屏的 Windows 笔电也会报触摸点，
// 但它们有键盘，Enter 提示仍然有用。
function isTouchUI() {
  try {
    return window.matchMedia('(hover: none) and (pointer: coarse)').matches;
  } catch (e) {
    return false;
  }
}
/* `/` 指令表（Codex 路线精简版）：
   - kind=local：本地立即执行；kind=ai：交给 AI 处理（takesText=true 需要正文）
   - 只认输入框开头的命令 token；具体解析见 cmpParseCommandInput
   - 组顺序按实际使用价值排列：AI 输入优化在前，会话 / 视图在后 */
const CMP_COMMANDS = [
  { cmd: '/polish',    desc: '轻改输入：补指代与产出，保留原话', kind: 'ai', action: 'polish', group: 'AI', takesText: true, keywords: '润色 轻改 polish ai 优化' },
  { cmd: '/deep',      desc: '深度具体化：/deep [trae] 内容（trae 为激进扩写）', kind: 'ai', action: 'deep', group: 'AI', takesText: true, keywords: '深度 具体化 deep 扩写 预览 trae 激进 规格' },
  { cmd: '/translate', desc: 'AI 翻译：/translate [目标语言] 文本', kind: 'ai', action: 'translate', group: 'AI', takesText: true, keywords: '翻译 translate 语言' },
  { cmd: '/skill',     desc: '调用 Skill：/skill <skill-id 或名称> [补充说明]', kind: 'skill', action: 'skill', group: 'Skill', keywords: 'skill 技能 调用 复述 术语 in-your-own-words reframe' },
  { cmd: '/clear',     desc: '清空当前会话对话（需确认）',       kind: 'local', action: 'clear', group: '会话', keywords: '清空 对话 清空会话 clear' },
  { cmd: '/new',       desc: '新建空白会话',                     kind: 'local', action: 'new', group: '会话', keywords: '新建 新会话 new' },
  { cmd: '/compact',   desc: '压缩较早的历史对话',               kind: 'local', action: 'compact', group: '会话', keywords: '压缩 上下文 compact' },
  { cmd: '/continue',  desc: '像普通消息一样发送「Continue」', kind: 'local', action: 'continue', group: '会话', keywords: '继续 续上 恢复 断网 余额不足 暂停 英文 continue resume' },
  { cmd: '/kb',        desc: '打开知识库 / 记忆图谱',            kind: 'local', action: 'kb', group: '视图', keywords: '知识库 记忆 kb' },
  { cmd: '/settings',  desc: '打开设置',                         kind: 'local', action: 'settings', group: '视图', keywords: '设置 settings' },
  { cmd: '/help',      desc: '打开功能说明（设置 → 帮助）',      kind: 'local', action: 'help', group: '视图', keywords: '帮助 说明 功能 手册 文档 使用 指南 help faq' },
  { cmd: '/theme',     desc: '切换浅色 / 深色主题',             kind: 'local', action: 'theme', group: '视图', keywords: '主题 深浅色 theme' },
];
let _popOpen = false;
let _popItems = [];
let _popIndex = -1;
/* `/` 指令输入体验：语法分色镜像 / 灰色后缀 / Tab 循环选中 / IME 组词时暂停 */
let _cmdCycle = null;      // { start, end, popIndexes: number[], index: number } | null
let _cmdSel = null;        // Tab 补全后蓝色选中的输入片段 { start, end }
let _cmdComposing = false; // IME 组词中：暂时退出透明输入框，保证候选框/下划线正常
let _refNodes = [];        // `#` 引用的数据源之一：当前会话的记忆条目（预加载缓存）
let _refFiles = [];        // `#` 引用的数据源之二：当前沙箱里的文件（相对路径）
let _refFilesKey = '';     // 会话 + 沙箱路径；变了才重新拉树，避免每次敲 # 都请求
/* ---------- `/skill` 组合指令的 Skill 补全数据（所有启用中的 Skill） ---------- */
let _skillCmdList = [];
let _skillCmdAt = 0;
let _skillCmdLoading = null;
function loadSkillCmdList() {
  if (_skillCmdLoading) return _skillCmdLoading;
  if (_skillCmdAt && Date.now() - _skillCmdAt < 30000) return Promise.resolve(_skillCmdList);
  _skillCmdLoading = Promise.resolve(api('/api/skills', { op: 'list' })).then((r) => {
    const items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    _skillCmdList = items.filter((it) => it && it.id && it.enabled !== false)
      .map((it) => ({ id: String(it.id), name: String(it.name || it.id), description: String(it.description || '') }));
    _skillCmdAt = Date.now();
    return _skillCmdList;
  }).catch(() => {
    _skillCmdList = [];
    _skillCmdAt = Date.now();
    return _skillCmdList;
  }).finally(() => {
    _skillCmdLoading = null;
    const inp = cmpInput();
    if (inp && /^\/skill[ \t]/.test(inp.value)) cmpDetect();   // 数据回来时补渲染
  });
  return _skillCmdLoading;
}
function cmpFindSkill(token) {
  const q = String(token || '').trim().toLowerCase();
  if (!q) return null;
  return _skillCmdList.find((s) => s.id.toLowerCase() === q || s.name.toLowerCase() === q) || null;
}
/** 拆 `/skill` 的参数：优先匹配已知 id / 名称前缀（兼容带空格的名称），其余部分作为补充说明。 */
function cmpSplitSkillRest(rest) {
  const raw = String(rest || '').trim();
  if (!raw) return { token: '', body: '', skill: null };
  const low = raw.toLowerCase();
  const sorted = _skillCmdList.slice().sort((a, b) => b.id.length - a.id.length);
  for (const s of sorted) {
    for (const key of [s.id, s.name]) {
      const kl = key.toLowerCase();
      if (low === kl) return { token: key, body: '', skill: s };
      if (low.startsWith(kl) && /^\s/.test(raw.slice(key.length))) {
        return { token: key, body: raw.slice(key.length).trim(), skill: s };
      }
    }
  }
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(raw);
  return { token: m ? m[1] : '', body: m ? (m[2] || '').trim() : '', skill: null };
}
let _refDocs = [];         // `#doc` 的数据源：知识库条目（来自统一知识检索）
let _refNotes = [];        // `#` 笔记库条目：{ path, title }
let _refKnowledgeLoading = false;
let _refKnowledgeKey = ''; // 会话 id：切会话要重新拉当前会话的记忆条目
let _refKnowledgeAt = 0;   // 上次拉取时间：超过 30s 允许刷新，新建的知识条目不用重开页面
function cmpInput() { return $('#input'); }
/* ---------- 历史记录（localStorage） ---------- */
function cmpHistory() {
  try { return JSON.parse(localStorage.getItem(CMP_HISTORY_KEY) || '[]') || []; }
  catch (e) { return []; }
}
function cmpRemember(text) {
  const t = (text || '').trim();
  if (!t || t.length < 2) return;
  let h = cmpHistory().filter((x) => x !== t);
  h.unshift(t);
  if (h.length > CMP_HISTORY_MAX) h = h.slice(0, CMP_HISTORY_MAX);
  try { localStorage.setItem(CMP_HISTORY_KEY, JSON.stringify(h)); } catch (e) { /* 忽略 */ }
}
/* ---------- 输入历史导航 ----------
   ↑ 逐条往旧、↓ 逐条往新；翻过最新时恢复开始浏览前的草稿。
   只在「空框 / 光标在开头 / 正在浏览」时接管 ↑，避免抢走多行编辑的光标移动；
   ↓ 只在浏览状态下接管。输入法组词与补全菜单展开时由调用方先行拦截。 */
let _cmpHistIdx = -1;        // -1 = 不在历史浏览中
let _cmpHistDraft = '';      // 开始浏览前的草稿
function cmpHistoryReset() {
  _cmpHistIdx = -1;
  _cmpHistDraft = '';
}
function cmpAfterHistory(inp) {
  autoGrow(); cmpUpdateHint(); cmpUpdateClear();
  try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (e) { /* 忽略 */ }
}
function cmpHistoryNav(step) {          // step: -1 = 更旧，+1 = 更新
  const inp = cmpInput();
  if (!inp) return false;
  const h = cmpHistory();
  if (!h.length) return false;
  // 浏览中内容被别的入口改过（引用插入 / AI 润色等）：重新开始，避免错位继续
  if (_cmpHistIdx >= 0 && inp.value !== h[Math.min(_cmpHistIdx, h.length - 1)]) cmpHistoryReset();
  if (_cmpHistIdx < 0) {
    if (step > 0) return false;         // 没在浏览时 ↓ 保持原生光标行为
    _cmpHistDraft = inp.value;
    _cmpHistIdx = 0;
  } else {
    _cmpHistIdx += (step > 0 ? -1 : 1);
    if (_cmpHistIdx < 0) {              // 已翻过最新：恢复草稿
      _cmpHistIdx = -1;
      inp.value = _cmpHistDraft;
      _cmpHistDraft = '';
      cmpAfterHistory(inp);
      return true;
    }
    if (_cmpHistIdx >= h.length) _cmpHistIdx = h.length - 1;
  }
  inp.value = h[_cmpHistIdx];
  cmpAfterHistory(inp);
  return true;
}
/* ---------- `#` 引用源（记忆条目 + 沙箱文件） ---------- */
/* 知识类引用源统一走 /api/knowledge/search：一次拿回知识库条目 / 笔记 / 当前会话记忆节点 */
function refreshRefKnowledge() {
  if (_refKnowledgeLoading) return;
  const sid = String(state.sessions.current || '');
  if (sid === _refKnowledgeKey && _refKnowledgeAt && Date.now() - _refKnowledgeAt < 30000) return;
  _refKnowledgeLoading = true;
  api('/api/knowledge/search', {
    q: '', list: true, limit: 500, session_id: sid, types: ['kb_node', 'note', 'session_node'],
  }).then((r) => {
    if (sid !== String(state.sessions.current || '')) return;   // 期间切了会话，丢弃旧结果
    const list = (r && r.ok && r.items) || [];
    const docs = [];
    const notes = [];
    const nodes = [];
    list.forEach((it) => {
      if (!it) return;
      if (it.type === 'kb_node') {
        docs.push({ kb: it.kb_id, node: it.node_id, title: it.title, category: it.category || '' });
      } else if (it.type === 'note') {
        notes.push({ path: it.path, title: it.title });
      } else if (it.type === 'session_node') {
        nodes.push({ id: it.node_id, title: it.title, category: it.category || '' });
      }
    });
    _refDocs = docs;
    _refNotes = notes;
    _refNodes = nodes;
  }).catch(() => {
    if (sid === String(state.sessions.current || '')) _refDocs = []; _refNotes = []; _refNodes = [];
  }).then(() => {
    _refKnowledgeLoading = false;
    _refKnowledgeKey = sid;
    _refKnowledgeAt = Date.now();
    if (_popOpen) cmpDetect();          // 数据回来时菜单还开着：补一次渲染
  });
}
async function refreshRefFiles(s, key) {
  if (!s || !s.sandbox) { _refFiles = []; return; }
  try {
    // 扁平文件列表最多 4 层，由后端异步遍历，不再拉整棵嵌套树
    const r = await api('/api/sandbox/files', { session_id: state.sessions.current, depth: 4 });
    if (key !== _refFilesKey) return;           // 期间切了会话 / 换了目录，丢弃这次结果
    _refFiles = (r && r.ok && Array.isArray(r.files)) ? r.files : [];
  } catch (e) { _refFiles = []; }
  if (_popOpen) cmpDetect();
}
function ensureRefSources() {
  const s = (typeof curSession === 'function') ? curSession() : null;
  const key = String(state.sessions.current || '') + '|' + String((s && s.sandbox) || '');
  if (key !== _refFilesKey) { _refFilesKey = key; refreshRefFiles(s, key); }
  refreshRefKnowledge();
}
/* ---------- `#` 引用 chip：输入框上方可单独移除 ---------- */
const CMP_REF_ICONS = {
  file: 'note', folder: 'folder', code: 'code', terminal: 'terminal',
  git: 'branch', doc: 'book', memory: 'brain', chat: 'chat', note: 'notebook',
  problems: 'alert', rule: 'check-square', workspace: 'search',
};
function cmpRefLabel(r) {
  if (!r) return '';
  if (r.label) return r.label;
  switch (r.type) {
    case 'file': return String(r.path || '');
    case 'folder': return String(r.path || '') + '/';
    case 'code': return String(r.path || '选中代码') + (r.start ? ':' + r.start + '-' + r.end : '');
    case 'terminal': return '终端输出';
    case 'git': return '未提交改动';
    case 'doc': return String(r.title || '知识库条目');
    case 'note': return '笔记《' + String(r.title || r.path || '') + '》';
    case 'memory': return String(r.title || '记忆');
    case 'chat': return String(r.title || '历史对话');
    case 'problems': return 'IDE 问题';
    case 'rule': return '项目规则';
    case 'workspace': return '全仓检索';
    default: return String(r.type || '引用');
  }
}
function addCtxRef(ref) {
  if (!ref || !ref.type) return false;
  state.pendingRefs = state.pendingRefs || [];
  const key = [ref.type, ref.path || '', ref.start || '', ref.sid || '',
    ref.id || ref.node || '', ref.title || ''].join('|');
  // 终端 / Git 是「当前快照」，允许重复（内容可能已经变了）
  if (ref.type !== 'terminal' && ref.type !== 'git' && state.pendingRefs.some((x) => x.__key === key)) {
    toast('已经在引用里了');
    return false;
  }
  ref.__key = key;
  state.pendingRefs.push(ref);
  renderRefBar();
  return true;
}
function removeCtxRef(index) {
  state.pendingRefs = (state.pendingRefs || []).filter((_, i) => i !== index);
  renderRefBar();
}
function clearCtxRefs() {
  if (!(state.pendingRefs || []).length) return;
  state.pendingRefs = [];
  renderRefBar();
}
function renderRefBar() {
  const bar = $('#ref-bar');
  if (!bar) return;
  const list = state.pendingRefs || [];
  bar.classList.toggle('hidden', !list.length);
  bar.innerHTML = '';
  list.forEach((r, i) => {
    const chip = document.createElement('span');
    chip.className = 'quote-chip ref-chip';
    const label = cmpRefLabel(r);
    chip.title = label;
    chip.innerHTML = icon(CMP_REF_ICONS[r.type] || 'note')
      + '<span class="quote-label">' + escapeHtml(label) + '</span>';
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'quote-x';
    x.title = '移除这条引用';
    x.textContent = '✕';
    x.onclick = () => removeCtxRef(i);
    chip.appendChild(x);
    bar.appendChild(chip);
  });
}
/* 发送时只带定位信息（终端 / 选区带一份快照文本），正文由服务端现取 */
function cmpRefPayload() {
  return (state.pendingRefs || []).map((r) => {
    const out = {};
    ['type', 'path', 'page', 'start', 'end', 'text', 'sid', 'id', 'kb', 'node', 'title'].forEach((k) => {
      if (r[k] != null && r[k] !== '') out[k] = r[k];
    });
    return out;
  });
}
/* 深改的最小上下文：当前沙箱 + 当前文件 / 选区 + 已挂 # 引用（只传定位与短节选，不传整段会话）。 */
function cmpDeepContext() {
  const s = (typeof curSession === 'function' ? curSession() : null) || {};
  const inp = cmpInput();
  let selection = null;
  if (inp && Number(inp.selectionEnd) > Number(inp.selectionStart)) {
    const a = Number(inp.selectionStart) || 0;
    const b = Number(inp.selectionEnd) || 0;
    const t = String(inp.value || '').slice(a, b).slice(0, 400);
    if (t) selection = { text: t, start: a, end: b };
  }
  const active = (typeof state !== 'undefined' && state.uiMode === 'ide' && state.ideOpen)
    ? String(state.ideOpen) : '';
  const attachments = [];
  ((typeof state !== 'undefined' && state.pendingImages) || []).slice(0, 4).forEach((im, i) => {
    attachments.push({ kind: 'image', name: '图片 ' + (i + 1), mime: String((im && im.mime) || ''), size: 0 });
  });
  ((typeof state !== 'undefined' && state.pendingDocs) || []).slice(0, 4).forEach((d) => {
    attachments.push({
      kind: 'doc', name: String((d && d.name) || '附件'), mime: String((d && d.mime) || ''), size: Number((d && d.size) || 0),
    });
  });
  return {
    sandbox: String(s.sandbox || ''), mode: String((typeof state !== 'undefined' && state.uiMode) || ''),
    active_file: active, selection, attachments: attachments.slice(0, 6),
    refs: (state.pendingRefs || []).slice(0, 8).map((r) => ({
      type: String(r.type || ''), path: String(r.path || ''), start: Number(r.start) || 0, end: Number(r.end) || 0,
      title: String(r.title || ''), label: cmpRefLabel(r), text: String(r.text || '').slice(0, 400),
    })),
  };
}
/* 轻改的最小上下文：只在出现「这个 / 那个 / 它」时带当前文件与已挂引用，
   用来把指代落到具体对象；不带附件、选区正文与仓库信号，保持轻量。 */
function cmpLightContext() {
  const active = (typeof state !== 'undefined' && state.uiMode === 'ide' && state.ideOpen)
    ? String(state.ideOpen) : '';
  return {
    active_file: active, refs: (state.pendingRefs || []).slice(0, 8).map((r) => ({
      type: String(r.type || ''), path: String(r.path || ''), start: Number(r.start) || 0, end: Number(r.end) || 0,
      title: String(r.title || ''), label: cmpRefLabel(r),
    })),
  };
}
/* ---------- 发送前预检（非阻塞：只提示缺什么，不拦发送） ----------
   目标：让用户的输入更容易被 AI 一次听懂。只做两件事：
   ① 输入停顿时判断「AI 会不会理解错」（指代 / 上下文 / 期望产出 / 多任务 / 约束）；
   ② 给一个「改清楚」入口：优先直接用模型返回的 rewrite，不额外再调一次模型。 */
let _precheckTimer = null;
let _precheckGaps = [];
let _precheckExample = '';
let _precheckRewrite = '';
let _precheckFor = '';
let _precheckBusy = false;
let _precheckFirstAt = 0;         // 本轮连续输入的起点：用来算 maxWait
let _precheckLastSentAt = 0;      // 上次真正发请求的时间：两次请求的最小间隔
const _precheckSeen = new Map();  // 同一段文字不重复调模型：text -> {gaps, example, rewrite}
// 只对「会改东西 / 排障 / 要 AI 动手」的输入做预检；闲聊、短句、/ 指令都不打扰
const _TASK_RE = /改|加|删|重构|优化|修|实现|调整|替换|做成|写一?个|新增|去掉|迁移|拆分|解决|排查|定位|看看|看下|报错/;
const PRECHECK_IDLE = 900;        // 停止输入这么久就检查
const PRECHECK_MAX_WAIT = 2200;   // 连续打字时最多憋这么久也要检查一次
const PRECHECK_MIN_GAP = 2000;    // 两次真实请求的最小间隔
const PRECHECK_SEEN_MAX = 30;
function cmpClearPrecheck() {
  _precheckGaps = [];
  _precheckExample = '';
  _precheckRewrite = '';
  _precheckFor = '';
  _precheckFirstAt = 0;
}
/* 建议是否还对得上当前文本：
   完全一致 → 用；检查完之后又接着打字（被检查的那段是当前文本前缀）→ 仍然用。
   以前只认完全一致，于是「预检跑完了但用户还在打字」= 结果被扔掉、永远看不到提示。 */
function cmpPrecheckMatches(cur) {
  if (!_precheckFor) return false;
  if (cur === _precheckFor) return true;
  return cur.length > _precheckFor.length && cur.indexOf(_precheckFor) === 0;
}
function _precheckApply(r) {
  _precheckGaps = (r.gaps || []).slice(0, 3);
  _precheckExample = String(r.example || '');
  _precheckRewrite = String(r.rewrite || '');
}
async function _precheckRun(text) {
  const cached = _precheckSeen.get(text);
  if (cached) {
    _precheckApply(cached);
    _precheckFor = text;
    cmpUpdateHint();
    return;
  }
  _precheckBusy = true;
  _precheckLastSentAt = Date.now();
  cmpUpdateHint();
  try {
    const payload = { text: text, action: 'check', context: cmpDeepContext() };
    if (typeof state !== 'undefined' && state.sessions && state.sessions.current) {
      payload.session_id = String(state.sessions.current);
    }
    const r = await api('/api/compose', payload);
    if (!r || !r.ok) return;          // 失败静默：预检不该影响输入
    _precheckApply(r);
    _precheckSeen.set(text, {
      gaps: _precheckGaps, example: _precheckExample, rewrite: _precheckRewrite,
    });
    while (_precheckSeen.size > PRECHECK_SEEN_MAX) {
      _precheckSeen.delete(_precheckSeen.keys().next().value);
    }
    _precheckFor = text;
  } catch (e) {
    /* 静默：预检失败不该影响输入 */
  } finally {
    _precheckBusy = false;
    cmpUpdateHint();
  }
}
function cmpSchedulePrecheck() {
  clearTimeout(_precheckTimer);
  const inp = cmpInput();
  if (!inp) return;
  if (!cmpPrecheckWanted(inp.value.trim())) {
    if (_precheckGaps.length || _precheckBusy) { cmpClearPrecheck(); cmpUpdateHint(); }
    return;
  }
  const now = Date.now();
  if (!_precheckFirstAt) _precheckFirstAt = now;
  // 取最早的那个截止时间：① 停手 900ms 就想检查；② 连续打字也别永远等不到，最多憋 2.2s；
  // ③ 同时保证两次请求至少隔 2s，别一个字符一次调用。
  let due = Math.min(now + PRECHECK_IDLE, _precheckFirstAt + PRECHECK_MAX_WAIT);
  if (_precheckLastSentAt) due = Math.max(due, _precheckLastSentAt + PRECHECK_MIN_GAP);
  _precheckTimer = setTimeout(() => {
    _precheckFirstAt = Date.now();     // 下一轮重新计 maxWait
    const box = cmpInput();
    const cur = box ? box.value.trim() : '';
    if (!cmpPrecheckWanted(cur)) return;
    _precheckRun(cur);
  }, Math.max(0, due - now));
}
function cmpPrecheckWanted(text) {
  return !!text && text.length >= 12 && !text.startsWith('/') && _TASK_RE.test(text);
}
/* ---------- 实时反馈（字符数 / 状态提示） ---------- */
/* 发送键提示跟快捷键注册表同源：用户改键后，提示文案不再写死 Enter。 */
function cmpHintSendKey() {
  try {
    if (typeof hkDef !== 'function' || typeof hkKeysOfDef !== 'function' || typeof hkLabel !== 'function') return 'Enter';
    const ov = JSON.parse(localStorage.getItem('hotkeys_v1') || '{}');
    for (const id of ['cmp.sendEnter', 'cmp.send']) {
      const keys = hkKeysOfDef(hkDef(id), ov);
      if (keys && keys.length) return hkLabel(keys[0]);
    }
  } catch (e) { /* 注册表未加载 / 存储损坏时回退 */ }
  return 'Enter';
}
/* 生成中把计划进度带进输入区提示：长任务动辄十几分钟，用户不必上翻找计划卡 */
function cmpPlanProgress() {
  try {
    const titles = document.querySelectorAll('#chat .plan-card .plan-title');
    if (!titles.length) return '';
    const t = String(titles[titles.length - 1].textContent || '');
    const m = /(\d+)\s*\/\s*(\d+)\s*步/.exec(t);
    return m ? '计划 ' + m[1] + '/' + m[2] : '';
  } catch (e) {
    return '';
  }
}
function cmpUpdateHint() {
  const el = $('#composer-hint');
  const inp = cmpInput();
  if (!el || !inp) return;
  const n = inp.value.length;
  const over = n > CMP_LONG_TEXT;
  const sendKey = cmpHintSendKey();
  const streaming = typeof isStreaming === 'function'
    ? isStreaming() : !!(typeof state !== 'undefined' && state.streaming);
  // 正在修改历史消息：优先显示状态，避免用户以为在写一条新消息
  if (editTarget && editTarget.sid === String((state && state.sessions && state.sessions.current) || '')) {
    el.textContent = '正在修改第 ' + (editTarget.index + 1) + ' 条消息'
      + (isTouchUI() ? '' : ' · ' + sendKey + ' 发送 · Esc 取消');
    el.classList.add('warn');
    return;
  }
  // `/` 指令：直接把「按 Enter 执行什么 / 还缺什么」写在提示行里
  const cmdHint = cmpCommandHint();
  if (cmdHint) {
    el.textContent = cmdHint;
    el.classList.toggle('warn', over || cmdHint.startsWith('未知') || cmdHint.startsWith('用法：'));
    return;
  }
  // 预检建议优先显示：只在「还对得上当前内容」时有效，避免提示过期内容
  if (_precheckGaps.length && cmpPrecheckMatches(inp.value.trim())) {
    el.innerHTML = '<span class="cmp-line">建议补充：' + _precheckGaps.map(escapeHtml).join(' · ') +
      ' <button type="button" class="cmp-fix" title="改成 AI 更容易一次做对的指令">改清楚</button></span>' + (_precheckExample
        ? '<span class="cmp-line cmp-example">示例：' + escapeHtml(_precheckExample) + '</span>'
        : '');
    el.classList.add('warn');
    const b = el.querySelector('.cmp-fix');
    if (b) b.onclick = () => cmpApplyPrecheckRewrite();
    return;
  }
  // 触屏设备没有物理键盘：别再显示 Enter / Shift+Enter 这类用不上的提示，
  // 否则手机底栏会被挤到截断。
  const touch = isTouchUI();
  let txt = over
    ? ('内容较长（' + n + ' 字），建议精简或拆分')
    : (n ? (touch ? (n + ' 字') : (n + ' 字 · ' + (streaming ? sendKey + ' 排队' : sendKey + ' 发送') + ' · Shift+Enter 换行'))
         : (streaming
            ? (touch ? '正在生成… · 可继续输入，发送后排队'
                     : '正在生成… · 可继续输入，' + sendKey + ' 排队，本轮结束后自动发送')
            : (touch ? '/ 指令 · # 引用上下文'
                     : sendKey + ' 发送 · Shift+Enter 换行 · / 指令 · # 引用上下文')));
  // 有请求在路上时给个反馈：否则「点了没反应」和「没触发」用户分不出来
  if (_precheckBusy && n) txt = '预检中… · ' + txt;
  if (streaming) {
    const plan = cmpPlanProgress();
    if (plan) txt = plan + ' · ' + txt;
  }
  if (el.textContent !== txt) el.textContent = txt;
  el.classList.toggle('warn', over);
}
function cmpUpdateClear() {
  const btn = $('#btn-clear-input');
  const inp = cmpInput();
  if (!btn || !inp) return;
  btn.classList.toggle('hidden', !inp.value);
}
/* ---------- `/` 指令语法分色 + 灰色后缀（底层镜像 pre，透明 textarea 在上面） ---------- */
function cmpCmdTokens(v) {
  const out = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(v))) out.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  return out;
}
function cmpCmdSkillPrefix(tok) {
  if (!tok || !_skillCmdList.length) return true;   // 列表未加载时不急着判红
  const q = tok.toLowerCase();
  return _skillCmdList.some((s) => s.id.toLowerCase().startsWith(q) || s.name.toLowerCase().startsWith(q));
}
function cmpCmdTokenClass(tok, idx, all) {
  const low = tok.toLowerCase();
  if (idx === 0) {
    const exact = CMP_COMMANDS.some((c) => c.cmd === low) || low === '/trae';
    const prefix = CMP_COMMANDS.some((c) => c.cmd.startsWith(low));
    return (exact || (prefix && all.length === 1)) ? 'cmd-lit' : 'cmd-err';
  }
  const cmd = (all[0] && all[0].text.toLowerCase()) || '';
  if (cmd === '/skill' && idx === 1) {
    if (cmpFindSkill(tok) || cmpCmdSkillPrefix(tok)) return 'cmd-arg-0';
    return 'cmd-err';
  }
  if (cmd === '/deep' && idx === 1 && /^(?:trae|--trae)$/i.test(tok)) return 'cmd-arg-0';
  if (!CMP_COMMANDS.some((c) => c.cmd === cmd) && cmd !== '/trae') return 'cmd-err';
  return 'cmd-arg-' + ((idx - 1) % 5);
}
function cmpCmdGhost() {
  if (!_popOpen || !_popItems.length || _cmdCycle) return '';
  const it = _popItems[_popIndex];
  if (!it || it.kind === 'group') return '';
  const inp = cmpInput();
  if (!inp) return '';
  const v = inp.value;
  if (it.kind === 'command') {
    if (v.startsWith('/') && it.cmd.toLowerCase().startsWith(v.toLowerCase())) return it.cmd.slice(v.length);
    return '';
  }
  if (it.kind === 'skill') {
    const m = /^\/skill[ \t]+([\s\S]*)$/.exec(v);
    const arg = m ? (m[1] || '') : '';
    if (!m || /\s/.test(arg)) return '';
    if (it.id.toLowerCase().startsWith(arg.toLowerCase())) return it.id.slice(arg.length);
    return '';
  }
  if (it.kind === 'deep_mode') {
    const m = /^\/deep[ \t]+([\s\S]*)$/.exec(v);
    const arg = m ? (m[1] || '') : '';
    if (!m || /\s/.test(arg)) return '';
    if (String(it.label || '').toLowerCase().startsWith(arg.toLowerCase())) return String(it.label).slice(arg.length);
    return '';
  }
  if (it.kind === 'history') {
    if (!v || it.label === v) return '';
    if (it.label.toLowerCase().startsWith(v.toLowerCase())) return it.label.slice(v.length);
    return '';
  }
  return '';
}
function cmpRenderInputOverlay() {
  const inp = cmpInput();
  const box = inp && inp.closest('.composer-box');
  const mir = $('#input-mirror');
  if (!inp || !box || !mir) return;
  const v = inp.value;
  const isCmd = v.startsWith('/');
  const ghost = cmpCmdGhost();
  const active = !_cmdComposing && (isCmd || !!ghost);
  box.classList.toggle('cmd-color', active);
  if (!active) {
    if (mir.innerHTML) mir.innerHTML = '';
    return;
  }
  let html = '';
  const pushSeg = (start, end, cls) => {
    if (end <= start) return;
    if (_cmdSel && _cmdSel.start < end && _cmdSel.end > start) {
      const a = Math.max(start, _cmdSel.start);
      const b = Math.min(end, _cmdSel.end);
      if (start < a) html += '<span class="' + cls + '">' + escapeHtml(v.slice(start, a)) + '</span>';
      html += '<span class="' + cls + ' cmd-sel">' + escapeHtml(v.slice(a, b)) + '</span>';
      if (b < end) html += '<span class="' + cls + '">' + escapeHtml(v.slice(b, end)) + '</span>';
    } else {
      html += '<span class="' + cls + '">' + escapeHtml(v.slice(start, end)) + '</span>';
    }
  };
  if (isCmd) {
    const toks = cmpCmdTokens(v);
    let cur = 0;
    for (let i = 0; i < toks.length; i += 1) {
      const t = toks[i];
      if (t.start > cur) pushSeg(cur, t.start, 'cmd-space');
      pushSeg(t.start, t.end, cmpCmdTokenClass(t.text, i, toks));
      cur = t.end;
    }
    if (cur < v.length) pushSeg(cur, v.length, 'cmd-space');
  } else {
    html += escapeHtml(v);
  }
  if (ghost) html += '<span class="cmd-ghost">' + escapeHtml(ghost) + '</span>';
  if (mir.innerHTML !== html) mir.innerHTML = html;
}
/* ---------- 补全面板 ---------- */
function cmpClosePop() {
  const pop = $('#composer-pop');
  const inp = cmpInput();
  if (!pop || !_popOpen) return;
  if (_cmdSel && inp) {
    try { inp.setSelectionRange(_cmdSel.end, _cmdSel.end); } catch (e) { /* 忽略 */ }
  }
  _popOpen = false; _popItems = []; _popIndex = -1;
  _cmdCycle = null; _cmdSel = null;
  pop.classList.add('hidden');
  pop.innerHTML = '';
  if (inp) {
    inp.setAttribute('aria-expanded', 'false');
    inp.removeAttribute('aria-activedescendant');
  }
  cmpRenderInputOverlay();
}
/** 只更新选中态与滚动位置，不重建 DOM（重建 innerHTML 会把 scrollTop 清零）。 */
function cmpPaintPopSelection() {
  const pop = $('#composer-pop');
  const inp = cmpInput();
  if (!pop) return;
  let active = null;
  pop.querySelectorAll('.cmp-item').forEach((el) => {
    const on = Number(el.dataset.i) === _popIndex;
    el.classList.toggle('on', on);
    el.setAttribute('aria-selected', on ? 'true' : 'false');
    if (on) active = el;
  });
  if (inp) {
    if (active) inp.setAttribute('aria-activedescendant', 'cmp-opt-' + _popIndex);
    else inp.removeAttribute('aria-activedescendant');
  }
  if (!active) return;
  // 只滚动下拉容器本身：选中项超出可视区时刚好滚到边缘，不带动页面
  const er = active.getBoundingClientRect();
  const pr = pop.getBoundingClientRect();
  if (er.top < pr.top) pop.scrollTop -= (pr.top - er.top);
  else if (er.bottom > pr.bottom) pop.scrollTop += (er.bottom - pr.bottom);
}
function cmpRenderPop() {
  const pop = $('#composer-pop');
  const inp = cmpInput();
  if (!pop) return;
  if (!_popItems.length) { cmpClosePop(); return; }
  pop.innerHTML = _popItems.map((it, i) => {
    if (it.kind === 'group') return '<div class="cmp-group">' + escapeHtml(it.label) + '</div>';
    return '<div class="cmp-item' + (i === _popIndex ? ' on' : '') + '" role="option" id="cmp-opt-' + i +
      '" aria-selected="' + (i === _popIndex) + '" data-i="' + i + '">' +
      '<span class="cmp-main">' + escapeHtml(it.label) + '</span>' +
      (it.hint ? '<span class="cmp-hint">' + escapeHtml(it.hint) + '</span>' : '') + '</div>';
  }).join('');
  pop.classList.remove('hidden');
  _popOpen = true;
  if (inp) inp.setAttribute('aria-expanded', 'true');
  pop.querySelectorAll('.cmp-item').forEach((el) => {
    el.onmousedown = (e) => { e.preventDefault(); cmpAccept(Number(el.dataset.i)); };
  });
  cmpPaintPopSelection();
  cmpRenderInputOverlay();
}
// 给条目列表插入分组标题（同一 group 连续出现时只插一次）
function cmpWithGroups(items) {
  const out = [];
  let last = '';
  items.forEach((it) => {
    if (it.group && it.group !== last) {
      out.push({ kind: 'group', label: it.group });
      last = it.group;
    }
    out.push(it);
  });
  return out;
}
function cmpShow(items) {
  // 新候选列表 = 新的补全上下文：清掉上一轮的蓝色选中/循环，避免换上下文后错位替换
  _cmdCycle = null;
  _cmdSel = null;
  _popItems = items;
  _popIndex = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i].kind !== 'group') { _popIndex = i; break; }
  }
  cmpRenderPop();
}
// 上下键：跳过分组标题，只在可选条目之间移动
function cmpMove(dir) {
  if (_cmdCycle) { cmpCmdCycleMove(dir); return; }
  const n = _popItems.length;
  for (let k = 0; k < n; k++) {
    const i = (_popIndex + dir + n) % n;
    _popIndex = i;
    if (_popItems[i] && _popItems[i].kind !== 'group') break;
  }
  cmpPaintPopSelection();
  cmpRenderInputOverlay();
}
function cmpSelectablePopIndexes() {
  const out = [];
  for (let i = 0; i < _popItems.length; i += 1) {
    if (_popItems[i] && _popItems[i].kind !== 'group') out.push(i);
  }
  return out;
}
function cmpCmdCycleInsert(it) {
  if (!it) return '';
  if (it.kind === 'skill') return it.id;
  if (it.kind === 'deep_mode') return String(it.label || '');
  return String(it.cmd || it.insert || it.label || '');
}
/** Tab 补全：指令菜单直接把命令写入输入框；Skill / deep 子模式进入蓝色选中循环。 */
function cmpCmdTabAccept() {
  const it = _popItems[_popIndex];
  const inp = cmpInput();
  if (!it || !inp) return false;
  if (it.kind === 'command') {
    const entry = CMP_COMMANDS.find((c) => c.cmd === it.cmd);
    const needsSpace = !!(entry && (entry.takesText || entry.kind === 'skill'));
    inp.value = it.cmd + (needsSpace ? ' ' : '');
    const end = inp.value.length;
    try { inp.setSelectionRange(end, end); } catch (e) { /* 忽略 */ }
    _cmdCycle = null; _cmdSel = null;
    autoGrow(); cmpUpdateHint(); cmpUpdateClear();
    if (needsSpace) cmpDetect(); else cmpClosePop();
    cmpRenderInputOverlay();
    try { inp.focus(); } catch (e) { /* 忽略 */ }
    return true;
  }
  if (it.kind !== 'skill' && it.kind !== 'deep_mode') return false;
  const m = it.kind === 'skill'
    ? /^\/skill[ \t]+([\s\S]*)$/.exec(inp.value)
    : /^\/deep[ \t]+([\s\S]*)$/.exec(inp.value);
  if (!m) return false;
  const arg = m[1] || '';
  if (/\s/.test(arg)) return false;
  const start = inp.value.length - arg.length;
  const insert = cmpCmdCycleInsert(it);
  const indexes = cmpSelectablePopIndexes();
  const pos = Math.max(0, indexes.indexOf(_popIndex));
  _cmdCycle = { start: start, end: start + insert.length, popIndexes: indexes, index: pos };
  _cmdSel = { start: start, end: start + insert.length };
  const tail = inp.value.slice(start + arg.length);
  inp.value = inp.value.slice(0, start) + insert + tail;
  try { inp.setSelectionRange(start, start + insert.length); } catch (e) { /* 忽略 */ }
  autoGrow(); cmpUpdateHint(); cmpUpdateClear();
  cmpPaintPopSelection();
  cmpRenderInputOverlay();
  try { inp.focus(); } catch (e) { /* 忽略 */ }
  return true;
}
/** 已处于蓝色选中态：Tab / Shift+Tab 在候选之间替换当前 token。 */
function cmpCmdCycleMove(dir) {
  if (!_cmdCycle) return false;
  const inp = cmpInput();
  const n = _cmdCycle.popIndexes.length;
  if (!inp || !n) return false;
  _cmdCycle.index = (_cmdCycle.index + dir + n) % n;
  const pi = _cmdCycle.popIndexes[_cmdCycle.index];
  const it = _popItems[pi];
  if (!it) return false;
  const insert = cmpCmdCycleInsert(it);
  const tail = inp.value.slice(_cmdCycle.end);
  inp.value = inp.value.slice(0, _cmdCycle.start) + insert + tail;
  _cmdCycle.end = _cmdCycle.start + insert.length;
  _cmdSel = { start: _cmdCycle.start, end: _cmdCycle.end };
  _popIndex = pi;
  try { inp.setSelectionRange(_cmdCycle.start, _cmdCycle.end); } catch (e) { /* 忽略 */ }
  autoGrow(); cmpUpdateHint(); cmpUpdateClear();
  cmpPaintPopSelection();
  cmpRenderInputOverlay();
  return true;
}
/** 退出蓝色选中态：折叠光标到片段头 / 尾，保留已补全文本。 */
function cmpCmdCycleCollapse(where) {
  if (!_cmdCycle) return;
  const cyc = _cmdCycle;
  _cmdCycle = null; _cmdSel = null;
  const inp = cmpInput();
  if (inp) {
    const pos = where === 'start' ? cyc.start : cyc.end;
    try { inp.setSelectionRange(pos, pos); } catch (e) { /* 忽略 */ }
  }
  cmpRenderInputOverlay();
}
function cmpAccept(i) {
  if (i < 0 || i >= _popItems.length) return;
  const it = _popItems[i];
  if (it.kind === 'group') return;
  cmpClosePop();
  if (it.kind === 'command') { cmpRunCommand(it.cmd, it.action, { viaMenu: true }); return; }
  if (it.kind === 'skill') {
    const inp = cmpInput();
    if (!inp) return;
    const tpl = '/skill ' + it.id + ' ';
    inp.value = tpl;
    try { inp.setSelectionRange(tpl.length, tpl.length); } catch (e) { /* 忽略 */ }
    autoGrow(); cmpUpdateHint(); cmpUpdateClear();
    inp.focus();
    return;
  }
  if (it.kind === 'deep_mode') {
    const inp = cmpInput();
    if (!inp) return;
    const tpl = '/deep ' + String(it.label || 'trae') + ' ';
    inp.value = tpl;
    try { inp.setSelectionRange(tpl.length, tpl.length); } catch (e) { /* 忽略 */ }
    autoGrow(); cmpUpdateHint(); cmpUpdateClear();
    inp.focus();
    return;
  }
  if (it.kind === 'ctx') { cmpInsertCtx(it.ref); return; }
  if (it.kind === 'hash') { cmpInsertHash(it.insert || '#web '); return; }
  const inp = cmpInput();                       // history
  if (inp) {
    inp.value = it.label;
    try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (e) { /* 忽略 */ }
    autoGrow(); cmpUpdateHint(); cmpUpdateClear();
    inp.focus();
  }
}
/* `#` 菜单条目的统一构造：名称 / 说明 / 额外关键词都能命中 */
function cmpCtxItem(ref, hint, group, extra) {
  const label = cmpRefLabel(ref);
  return {
    kind: 'ctx', ref: ref, label: label, hint: hint, group: group,
    search: [label, hint, extra || ''].join(' ').toLowerCase(),
  };
}
/* 统一上下文菜单（对齐 Trae 的 #）：不依赖文件树的排前面，文件类按需追加 */
function cmpCtxItems(q) {
  const hit = (s) => !q || String(s || '').toLowerCase().indexOf(q) >= 0;
  const items = [];
  if (typeof ideCurrentCodeRef === 'function') {
    const sel = ideCurrentCodeRef();
    if (sel) {
      items.push(cmpCtxItem({ type: 'code', path: sel.path, start: sel.start,
        end: sel.end, text: sel.text }, '当前编辑器选区', '上下文', 'code 代码 选区 selection'));
    }
  }
  // 当前文件：Trae / VS Code 的 IDE 助手默认上下文；图片 / PDF 等二进制文件不作为文本上下文
  if (typeof state !== 'undefined' && state.uiMode === 'ide' && state.ideOpen) {
    const bad = (typeof ideIsImage === 'function' && ideIsImage(state.ideOpen))
      || (typeof ideIsPdf === 'function' && ideIsPdf(state.ideOpen));
    if (!bad) {
      items.push(cmpCtxItem({ type: 'file', path: state.ideOpen }, '当前打开的文件', '上下文', 'file 当前文件 current active'));
    }
  }
  if (typeof ideTermRecentText === 'function' && ideTermRecentText(1)) {
    items.push(cmpCtxItem({ type: 'terminal' }, '终端最近输出', '上下文', 'terminal 终端 输出 console'));
  }
  items.push(cmpCtxItem({ type: 'git' }, '当前未提交的 diff', '上下文', 'git diff 改动'));
  const probs = (typeof IDE_INTEL !== 'undefined' && IDE_INTEL.items) || [];
  if (probs.length) {
    items.push(cmpCtxItem({ type: 'problems' }, probs.length + ' 条诊断', '上下文', 'problems 问题 诊断'));
  }
  items.push(cmpCtxItem({ type: 'rule' }, 'AGENTS.md / CLAUDE.md', '上下文', 'rule 规则'));
  items.push(cmpCtxItem({ type: 'workspace' }, '按问题自动召回代码', '上下文', 'workspace 全仓 检索'));
  if (_refFiles.length) {
    const seen = new Set();
    const dirs = [];
    _refFiles.forEach((f) => {
      const parts = String(f).split('/');
      let acc = '';
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? acc + '/' + parts[i] : parts[i];
        if (!seen.has(acc)) { seen.add(acc); dirs.push(acc); }
      }
    });
    dirs.filter((d) => hit(d + ' 文件夹 folder')).slice(0, 10).forEach((d) => {
      items.push(cmpCtxItem({ type: 'folder', path: d }, '文件夹', '文件夹', d));
    });
    _refFiles.filter((f) => hit(f)).slice(0, 18).forEach((f) => {
      items.push(cmpCtxItem({ type: 'file', path: f }, '文件', '沙箱文件', f));
    });
  }
  _refDocs.filter((d) => hit(String(d.title || '') + ' ' + String(d.category || '') + ' 知识库 doc'))
    .slice(0, 12).forEach((d) => {
      items.push(cmpCtxItem({ type: 'doc', kb: d.kb, node: d.node, title: d.title }, d.category || '知识库', '知识库', d.title));
    });
  _refNotes.filter((n) => hit(n.title + ' 笔记 note'))
    .slice(0, 10).forEach((n) => {
      items.push(cmpCtxItem({ type: 'note', path: n.path, title: n.title }, '笔记', '笔记库', n.title + ' note'));
    });
  _refNodes.filter((n) => hit(String(n.title || '') + ' 记忆'))
    .slice(0, 8).forEach((n) => {
      items.push(cmpCtxItem({ type: 'memory', id: n.id, title: String(n.title || '') },
        String(n.category || '记忆'), '记忆条目', '记忆'));
    });
  ((state.sessions && state.sessions.sessions) || []).filter((s) => s.id !== state.sessions.current && hit(s.title))
    .slice(0, 6).forEach((s) => {
      items.push(cmpCtxItem({ type: 'chat', sid: s.id, title: String(s.title || s.id) }, '历史对话', '历史对话', 'chat'));
    });
  if (hit('web 联网 网页 url')) {
    items.push({ kind: 'hash', label: '#web', insert: '#web ', hint: '本轮强制联网：写 #web 问题，或 #web <URL> 问题 直接读该页', group: '联网',
      search: '#web web 联网 搜索 网页 url 读页 抓取' });
  }
  const out = items.filter((it) => !q || (it.search || '').indexOf(q) >= 0);
  return cmpWithGroups(out.slice(0, 48));
}
/* 接受一条上下文引用：终端在这里取快照，然后清掉输入框里正在输入的 `#query` */
function cmpInsertCtx(ref) {
  if (!ref) return;
  if (ref.type === 'terminal') {
    const text = (typeof ideTermRecentText === 'function') ? ideTermRecentText(8000) : '';
    if (!text) { toast('终端还没有输出'); return; }
    ref.text = text;
  }
  cmpDropHashQuery();
  addCtxRef(ref);
}
function cmpDropHashQuery() {
  const inp = cmpInput();
  if (!inp) return;
  const pos = inp.selectionStart || 0;
  const before = inp.value.slice(0, pos);
  const h = before.lastIndexOf('#');
  if (h < 0) return;
  const after = inp.value.slice(pos);
  inp.value = before.slice(0, h) + after;
  try { inp.setSelectionRange(h, h); } catch (e) { /* 忽略 */ }
  autoGrow(); cmpUpdateHint(); cmpUpdateClear();
  inp.focus();
}
/* ---------- 触发检测 ---------- */
function cmpDetect() {
  const inp = cmpInput();
  if (!inp) return;
  // `/skill <skill>`：命令后跟 Skill 名称 / id，按住 Minecraft 式补全；已输入空格分隔正文或完整匹配时收起
  const skillArg = /^\/skill[ \t]+([\s\S]*)$/.exec(inp.value);
  if (skillArg) {
    const arg = skillArg[1] || '';
    if (/\s/.test(arg)) { cmpClosePop(); return; }
    const q = arg.trim().toLowerCase();
    if (!_skillCmdList.length) loadSkillCmdList();
    const exact = _skillCmdList.some((s) => s.id.toLowerCase() === q || s.name.toLowerCase() === q);
    if (q && exact) { cmpClosePop(); return; }
    if (_skillCmdList.length) {
      const items = _skillCmdList.filter((s) => !q
        || s.id.toLowerCase().startsWith(q) || s.name.toLowerCase().startsWith(q))
        .slice(0, 20)
        .map((s) => ({ kind: 'skill', id: s.id, label: s.id, hint: s.name + (s.description ? ' · ' + s.description : '') }));
      if (items.length) { cmpShow(items); return; }
    }
    cmpClosePop();
    return;
  }
  // `/deep <mode>`：补全 `trae` 子模式（激进扩写）；出现正文后收起
  const deepArg = /^\/deep[ \t]+([\s\S]*)$/.exec(inp.value);
  if (deepArg) {
    const arg = deepArg[1] || '';
    if (/\s/.test(arg)) { cmpClosePop(); return; }
    const q = arg.toLowerCase();
    const items = [{ label: 'trae', hint: 'Trae 激进扩写（完整规格 + 编号需求清单）' }]
      .filter((m) => !q || m.label.startsWith(q))
      .map((m) => ({ kind: 'deep_mode', label: m.label, insert: m.label, hint: m.hint }));
    if (items.length) { cmpShow(items); return; }
    cmpClosePop();
    return;
  }
  // `/` 指令：只认输入框最开头正在输入的命令名（不含参数 / 正文）；
  // 一旦出现空格或正文就收起补全面板，由 Enter 直接执行并给出提示。
  if (inp.value.startsWith('/')) {
    const m = /^\/([A-Za-z][A-Za-z0-9-]*)?$/.exec(inp.value);
    if (m) {
      const q = (m[1] || '').toLowerCase();
      const items = CMP_COMMANDS.filter((c) => {
        if (!q) return true;
        if (c.cmd.slice(1).startsWith(q)) return true;
        return String(c.keywords || '').split(/\s+/).some((k) => k.toLowerCase().startsWith(q));
      }).map((c) => ({ kind: 'command', cmd: c.cmd, action: c.action, label: c.cmd, hint: c.desc, group: c.group }));
      if (items.length) { cmpShow(cmpWithGroups(items)); return; }
    }
    cmpClosePop();
    return;
  }
  const pos = inp.selectionStart || 0;
  const before = inp.value.slice(0, pos);
  const lineStart = before.lastIndexOf('\n') + 1;
  const line = before.slice(lineStart);
  // `#` 上下文菜单（对齐 Trae）：文件 / 文件夹 / 代码 / 文档 / 终端 / Git / 问题 / 网页
  const hash = line.lastIndexOf('#');
  if (hash >= 0 && (hash === 0 || /\s/.test(line[hash - 1]))) {
    const tail = line.slice(hash + 1);
    // 「# 标题」是 Markdown 标题；# 后紧跟空白时不当引用
    if (!tail || !/^\s/.test(tail)) {
      const q = tail.trim().toLowerCase();
      ensureRefSources();
      const items = cmpCtxItems(q);
      if (items.length) { cmpShow(items); return; }
    }
  }
  // 历史补全：整框非空、单行、前缀匹配
  const v = inp.value.trim();
  if (v.length >= 2 && inp.value.indexOf('\n') < 0) {
    const low = v.toLowerCase();
    const items = cmpHistory().filter((h) => h !== v && h.toLowerCase().startsWith(low))
      .slice(0, CMP_POP_MAX).map((h) => ({ kind: 'history', label: h, hint: '历史' }));
    if (items.length) { cmpShow(items); return; }
  }
  cmpClosePop();
}
/* ---------- `#web` 插入 ---------- */
function cmpInsertHash(text) {
  const inp = cmpInput();
  if (!inp) return;
  const pos = inp.selectionStart || 0;
  const before = inp.value.slice(0, pos);
  const h = before.lastIndexOf('#');
  if (h < 0) return;
  const after = inp.value.slice(pos);
  inp.value = before.slice(0, h) + text + after;
  const np = h + text.length;
  try { inp.setSelectionRange(np, np); } catch (e) { /* 忽略 */ }
  autoGrow(); cmpUpdateHint(); cmpUpdateClear();
  inp.focus();
}
/* ---------- 指令解析与执行 ---------- */
const CMP_TRANSLATE_LANGS = /^(英文|英语|中文|汉语|日文|日语|韩文|韩语|法文|法语|德文|德语|西班牙语|俄语|葡萄牙语|意大利语|阿拉伯语|english|chinese|japanese|korean|french|german|spanish|russian|portuguese|italian|arabic|en|zh|ja|ko|fr|de|es|ru|pt|it|ar)$/i;
/** 只解析输入框最开头的 `/cmd[ 参数/正文]`；不匹配 / 未知命令返回 null。 */
function cmpParseCommandInput(value) {
  const raw = String(value ?? '');
  const m = /^\/([A-Za-z][A-Za-z0-9-]*)(?=$|\s)([\s\S]*)$/.exec(raw);
  if (!m) return null;
  const cmd = '/' + m[1].toLowerCase();
  const rest = m[2].replace(/^\s+/, '');
  // 旧 `/trae` 已整合进 `/deep trae`，保留静默别名避免肌肉记忆报错
  if (cmd === '/trae') {
    const deep = CMP_COMMANDS.find((c) => c.cmd === '/deep');
    if (deep) return { entry: deep, cmd: cmd, rest: 'trae' + (rest ? ' ' + rest : '') };
  }
  const entry = CMP_COMMANDS.find((c) => c.cmd === cmd);
  if (!entry) return null;
  return { entry: entry, cmd: cmd, rest: rest };
}
/** 深度具体化参数：/deep [trae|--trae] 内容；带 trae 前缀走 Trae 激进扩写。 */
function cmpParseDeepRest(rest) {
  const raw = String(rest || '').trim();
  const m = /^(?:--trae|trae)(?:\s+|$)([\s\S]*)$/i.exec(raw);
  if (m) return { aggressive: true, body: (m[1] || '').trim() };
  return { aggressive: false, body: raw };
}
/** 翻译参数：/translate [目标语言] 文本；不写语言默认英文。 */
function cmpParseTranslateRest(rest) {
  const raw = String(rest || '').trim();
  if (!raw) return { lang: '英文', body: '' };
  const first = raw.split(/\s+/)[0] || '';
  if (CMP_TRANSLATE_LANGS.test(first)) {
    return { lang: first, body: raw.slice(first.length).trim() };
  }
  return { lang: '英文', body: raw };
}
function cmpCommandHint() {
  const inp = cmpInput();
  if (!inp) return '';
  const parsed = cmpParseCommandInput(inp.value);
  if (!parsed) {
    const bad = /^\/([A-Za-z][A-Za-z0-9-]*)(?=\s)/.exec(inp.value);
    return bad ? '未知指令：/' + bad[1].toLowerCase() + ' · 输入 / 查看可用指令' : '';
  }
  const e = parsed.entry;
  if (e.cmd === '/skill') {
    const parts = cmpSplitSkillRest(parsed.rest);
    if (!parts.token) return '用法：/skill <skill-id 或名称> [补充说明]';
    const hit = parts.skill || cmpFindSkill(parts.token);
    if (hit) return '按 Enter 调用 Skill：' + hit.name + '（' + hit.id + '）';
    if (_skillCmdList.length) return '未知 Skill：' + parts.token + ' · 输入 /skill 查看可用 Skill';
    return '按 Enter 调用 Skill：' + parts.token;
  }
  if (e.cmd === '/deep') {
    const d = cmpParseDeepRest(parsed.rest);
    if (!d.body) return d.aggressive ? '用法：/deep trae 要扩写的内容' : '继续输入内容，按 Enter 执行 /deep';
    return d.aggressive
      ? '按 Enter 执行 /deep trae · Trae 激进扩写（先预览）'
      : '按 Enter 执行 /deep · 深度具体化（先预览）';
  }
  if (!e.takesText) {
    if (parsed.rest) {
      return e.cmd === '/clear'
        ? '用法：/clear（清空当前会话对话，不接受参数）'
        : '用法：' + e.cmd + '（不需要参数）';
    }
    return '按 Enter 执行 ' + e.cmd + ' · ' + e.desc;
  }
  if (e.action === 'translate') {
    const t = cmpParseTranslateRest(parsed.rest);
    if (!t.body) return '用法：/translate [目标语言] 要翻译的文本';
    return '按 Enter 执行 /translate → ' + t.lang;
  }
  if (!parsed.rest) return '继续输入内容，按 Enter 执行 ' + e.cmd;
  return '按 Enter 执行 ' + e.cmd + ' · ' + e.desc;
}
/** 从菜单选中需要正文的 AI 指令：先插入 `/cmd `，让用户接着写内容再回车。 */
function cmpInsertCommandTemplate(entry) {
  const inp = cmpInput();
  if (!inp || !entry) return;
  const tpl = entry.cmd + ' ';
  inp.value = tpl;
  try { inp.setSelectionRange(tpl.length, tpl.length); } catch (e) { /* 忽略 */ }
  autoGrow(); cmpUpdateHint(); cmpUpdateClear();
  try { inp.focus(); } catch (e) { /* 忽略 */ }
}
function cmpRunCommand(cmd, action, opts) {
  const inp = cmpInput();
  if (!inp) return;
  const entry = CMP_COMMANDS.find((c) => c.cmd === String(cmd || '').toLowerCase());
  if (!entry) return;
  const parsed = cmpParseCommandInput(inp.value);
  const rest = (parsed && parsed.entry.cmd === entry.cmd) ? parsed.rest : '';
  const viaMenu = !!(opts && opts.viaMenu);
  if (entry.kind === 'skill') {
    // `/skill`：组合指令。菜单选中时先补全成 `/skill ` 并打开 Skill 列表；Enter 时校验并发送。
    if (!rest) {
      if (viaMenu) {
        inp.value = '/skill ';
        try { inp.setSelectionRange(6, 6); } catch (e) { /* 忽略 */ }
        autoGrow(); cmpUpdateHint(); cmpUpdateClear();
        loadSkillCmdList();
        cmpDetect();
        try { inp.focus(); } catch (e) { /* 忽略 */ }
        return;
      }
      toast('用法：/skill <skill-id 或名称> [补充说明]');
      return;
    }
    const parts = cmpSplitSkillRest(rest);
    if (!parts.token) { toast('用法：/skill <skill-id 或名称> [补充说明]'); return; }
    const hit = parts.skill || cmpFindSkill(parts.token);
    if (!hit && _skillCmdList.length) {
      toast('没有找到 Skill：' + parts.token, 'error');
      return;
    }
    // 统一用规范 id 发送；保留 /skill 前缀，后端触发时直接锁定对应 Skill
    const msg = '/skill ' + (hit ? hit.id : parts.token) + (parts.body ? ' ' + parts.body : '');
    inp.value = msg;
    try { inp.setSelectionRange(msg.length, msg.length); } catch (e) { /* 忽略 */ }
    cmpHistoryReset();
    autoGrow(); cmpUpdateHint(); cmpUpdateClear();
    if (typeof sendMessage === 'function') sendMessage();
    else toast('当前版本不支持发送消息', 'error');
    return;
  }
  if (entry.kind === 'local') {
    // 本地指令不接受参数：/clear 额外防止「/clear 是什么意思」误触发清空
    if (rest) {
      toast(entry.cmd === '/clear'
        ? '用法：/clear（清空当前会话对话，不接受参数）'
        : '用法：' + entry.cmd + '（不需要参数）');
      return;
    }
    // /continue：等同于用户手打「Continue」发出去（走普通发送链路，排队 / 附件 / 队列都一致）
    if (entry.action === 'continue') {
      if (typeof sendMessage !== 'function') { toast('当前版本不支持继续对话', 'error'); return; }
      const msg = 'Continue';
      inp.value = msg;
      try { inp.setSelectionRange(msg.length, msg.length); } catch (e) { /* 忽略 */ }
      cmpHistoryReset();
      autoGrow();
      sendMessage();
      return;
    }
    inp.value = '';
    cmpHistoryReset();
    autoGrow(); cmpUpdateHint(); cmpUpdateClear();
    switch (entry.action) {
      case 'clear':
        if (typeof clearCurrentConversation === 'function') clearCurrentConversation();
        else toast('当前版本不支持清空会话', 'error');
        break;
      case 'new': if (typeof newSession === 'function') newSession(); break;
      case 'compact': if (typeof compressContextManually === 'function') compressContextManually(); break;
      case 'kb': if (typeof openKbModal === 'function') openKbModal(); break;
      case 'settings':
        if (window.gmOpenSettings) window.gmOpenSettings();
        else if (typeof openModal === 'function') openModal();
        break;
      case 'help':
        if (window.gmOpenSettings) window.gmOpenSettings({ tab: 'help' });
        else if (typeof openModal === 'function') openModal({ tab: 'help' });
        break;
      case 'theme': { const b = $('#btn-theme'); if (b) b.click(); break; }
      default: break;
    }
    try { inp.focus(); } catch (e) { /* 忽略 */ }
    return;
  }
  // AI 指令：从菜单选中且还没写内容时，只插入模板，不空跑
  if (viaMenu && !rest) { cmpInsertCommandTemplate(entry); return; }
  if (entry.action === 'translate') {
    const t = cmpParseTranslateRest(rest);
    if (!t.body) {
      if (!rest && !viaMenu) { cmpInsertCommandTemplate(entry); return; }
      toast('用法：/translate [目标语言] 要翻译的文本');
      return;
    }
    inp.value = t.body;
    autoGrow(); cmpUpdateHint(); cmpUpdateClear();
    try { inp.focus(); } catch (e) { /* 忽略 */ }
    improveInput('translate', t.lang);
    return;
  }
  if (entry.action === 'deep') {
    const d = cmpParseDeepRest(rest);
    if (!d.body) {
      if (d.aggressive) {
        const tpl = '/deep trae ';
        inp.value = tpl;
        try { inp.setSelectionRange(tpl.length, tpl.length); } catch (e) { /* 忽略 */ }
        autoGrow(); cmpUpdateHint(); cmpUpdateClear();
        try { inp.focus(); } catch (e) { /* 忽略 */ }
        return;
      }
      if (!rest) { cmpInsertCommandTemplate(entry); return; }
      toast('用法：/deep [trae] 内容');
      return;
    }
    inp.value = d.body;
    autoGrow(); cmpUpdateHint(); cmpUpdateClear();
    try { inp.focus(); } catch (e) { /* 忽略 */ }
    improveInput(d.aggressive ? 'trae' : 'deep');
    return;
  }
  if (!rest) { cmpInsertCommandTemplate(entry); return; }
  inp.value = rest;
  autoGrow(); cmpUpdateHint(); cmpUpdateClear();
  try { inp.focus(); } catch (e) { /* 忽略 */ }
  improveInput(entry.action || entry.cmd.slice(1));
}
/* ---------- L2：AI 优化输入 ---------- */
function cmpSetHint(html) {
  const el = $('#composer-hint');
  if (el) el.innerHTML = html;
}
/* 反馈埋点：只记事件与规模，不发送任何正文；失败静默，不影响输入。 */
function cmpComposeFeedback(event, extra) {
  try {
    const payload = Object.assign({ event: event }, extra || {});
    Promise.resolve(api('/api/compose/feedback', payload)).catch(() => {});
  } catch (e) { /* 忽略 */ }
}
function cmpShowUndo(before, action) {
  const el = $('#composer-hint');
  if (!el) return;
  el.innerHTML = '已优化 · <button type="button" class="cmp-undo">撤销</button>';
  const b = el.querySelector('.cmp-undo');
  if (b) {
    b.onclick = () => {
      const inp = cmpInput();
      if (inp) { inp.value = before; autoGrow(); cmpUpdateHint(); cmpUpdateClear(); inp.focus(); }
      cmpComposeFeedback('undo', { action: action || '' });
    };
  }
}
/* AI 优化按钮的三态反馈：busy（改中）/ done（改完）/ 空闲。
   done 只在按钮上闪 1.2s，之后自动摘掉；连续点两次时强制重启动画。 */
function cmpImproveFx(btn, state) {
  if (!btn) return;
  if (state === 'busy') {
    btn.classList.remove('done');
    void btn.offsetWidth;              // 强制回流：连续优化时动画能重新播
    btn.classList.add('busy');
  } else if (state === 'done') {
    btn.classList.remove('busy');
    btn.classList.add('done');
    clearTimeout(btn._doneTimer);
    btn._doneTimer = setTimeout(() => btn.classList.remove('done'), 1200);
  } else {
    btn.classList.remove('busy');
  }
}
/* 每次润色 / 改写都领一个序号：晚到的旧结果不允许覆盖新内容。
   （连点两次、或等结果时用户改了输入 / 已发送，都靠它丢弃过期结果。） */
let _improveSeq = 0;
/* 「改清楚」：优先直接用预检返回的 rewrite（不再多调一次模型）；
   没有 rewrite 时退回 polish，让模型按新规则补全。 */
function cmpApplyPrecheckRewrite() {
  const inp = cmpInput();
  if (!inp) return;
  const before = inp.value;
  const next = String(_precheckRewrite || '').trim();
  if (!next) {
    cmpClearPrecheck();
    improveInput('polish');
    return;
  }
  _improveSeq++;                       // 作废在飞的润色请求
  inp.value = next;
  autoGrow(); cmpUpdateClear(); cmpUpdateHint();
  cmpShowUndo(before, 'precheck');
  cmpComposeFeedback('apply', {
    action: 'precheck', input_chars: before.length, output_chars: next.length,
  });
  // 模型没把握的地方写成（待确认：…）：选中第一处，用户直接打字替换
  const m = /（待确认：[^）]*）|\(待确认:[^)]*\)/.exec(next);
  if (m) {
    try { inp.setSelectionRange(m.index, m.index + m[0].length); } catch (e) { /* 忽略 */ }
  }
  inp.focus();
}
let _deepPreview = null;
function cmpHideDeepPreview() {
  const box = $('#compose-preview');
  if (box) { box.classList.add('hidden'); box.textContent = ''; }
  _deepPreview = null;
}
/* 预览展示：把「目标：…；…」拆成小标题 + 要点，避免长句堆成一整段。
   只影响展示；应用时仍使用原始 seg，不改变生成文本。 */
function cpSplitTop(text, seps) {
  const out = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '（' || ch === '(' || ch === '【' || ch === '[') depth += 1;
    else if (ch === '）' || ch === ')' || ch === '】' || ch === ']') depth = Math.max(0, depth - 1);
    if (depth === 0 && seps.indexOf(ch) >= 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
function cpSplitLines(body) {
  const raw = String(body || '').replace(/\r/g, '');
  const items = [];
  raw.split(/\n+/).forEach((line) => {
    const t = line.trim();
    if (!t) return;
    // 括号外才拆：默认值 / 待确认里的分号不应被拆开
    items.push.apply(items, cpSplitTop(t, ['；', ';', '。']));
  });
  const out = [];
  items.forEach((it) => {
    if (it.length <= 90) { out.push(it); return; }
    // 仍很长的条目再按逗号拆一次，避免一行超过两三行
    const parts = cpSplitTop(it, ['，', ',']);
    if (parts.length > 1) out.push.apply(out, parts);
    else out.push(it);
  });
  return out.filter(Boolean);
}
function cpAppendAnnotated(parent, text) {
  const re = /（(待确认|默认)[^）]*）/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    const span = document.createElement('span');
    span.className = 'cp-anno';
    span.dataset.kind = m[1];
    span.textContent = m[0];
    parent.appendChild(span);
    last = m.index + m[0].length;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}
function cpRenderBlock(container, seg) {
  const text = String(seg || '').trim();
  // 「1. 我要完成什么：…」/「目标：…」：取出小标题
  const m = /^(?:(\d+)[.、．]\s*)?([^：:\n]{1,20})[：:]\s*([\s\S]*)$/.exec(text);
  let label = '';
  let body = text;
  // 纯 URL / 带路径的「label」不当作小节标题，避免把链接拆坏
  const labelLike = m && m[2] && m[3] != null
    && !/^https?:\/\//i.test(text) && !/[./\\]/.test(m[2]);
  if (labelLike) {
    label = m[2].trim();
    body = m[3].trim();
  }
  if (label) {
    const head = document.createElement('div');
    head.className = 'cp-sec-head';
    head.textContent = label;
    container.appendChild(head);
  }
  const items = cpSplitLines(body);
  const wrap = document.createElement('div');
  wrap.className = label ? 'cp-sec-body' : 'cp-plain';
  if (items.length > 1) {
    // 已经是「1) / 2)」编号的步骤不再加圆点，避免出现「• 1)」双重编号。
    // 用 some：长条目按分号拆开后可能只有首条带编号，仍按分行展示更稳。
    const numbered = items.some((t) => /^\s*\d+[.)、．]/.test(t));
    const list = document.createElement(numbered ? 'div' : 'ul');
    list.className = 'cp-sec-list' + (numbered ? ' cp-sec-lines' : '');
    items.forEach((t) => {
      const row = document.createElement(numbered ? 'div' : 'li');
      cpAppendAnnotated(row, t);
      list.appendChild(row);
    });
    wrap.appendChild(list);
  } else {
    cpAppendAnnotated(wrap, items[0] || body);
  }
  container.appendChild(wrap);
}
/* 深度具体化预览：不直接覆盖输入框，先展示检查项 / 依据 / 假设 / 待确认，再决定应用。 */
function cmpShowDeepPreview(before, data, pass) {
  const box = $('#compose-preview');
  if (!box) return;
  _deepPreview = { before: before, data: data || {}, pass: pass || 1 };
  const d = _deepPreview.data;
  const gaps = Array.isArray(d.gaps) ? d.gaps : [];
  const assumptions = Array.isArray(d.assumptions) ? d.assumptions : [];
  const rubric = (d.rubric && typeof d.rubric === 'object' && !Array.isArray(d.rubric)) ? d.rubric : null;
  const rubricKeys = ['goal_preserved', 'factual_grounding', 'actionability', 'structure', 'voice', 'clarification_fit'];
  const rubricVals = rubric ? rubricKeys.map((k) => Number(rubric[k]) || 0) : [];
  const warnings = Array.isArray(d.warnings) ? d.warnings : [];
  const facts = Array.isArray(d.facts_used) ? d.facts_used : [];
  const style = d.style === 'clarify' ? 'clarify' : (d.style === 'trae' ? 'trae' : 'task');
  const isClarify = style === 'clarify';
  const isAgg = !!d.aggressive;
  const styleLabel = style === 'trae' ? 'Trae 扩写' : (isClarify ? '需要补充' : '任务单');
  box.textContent = '';
  const head = document.createElement('div');
  head.className = 'cp-head';
  const title = document.createElement('span');
  title.className = 'cp-title';
  title.textContent = isClarify ? ((isAgg ? 'Trae 扩写' : '深度具体化') + ' · 需要补充信息')
    : (isAgg ? (pass > 1 ? 'Trae 扩写 · 第 2 遍' : 'Trae 扩写预览')
      : (pass > 1 ? '深度具体化 · 第 2 遍' : '深度具体化预览'));
  const styleTag = document.createElement('span');
  styleTag.className = 'cp-style';
  styleTag.textContent = styleLabel;
  const score = document.createElement('span');
  score.className = 'cp-score';
  if (rubric) {
    const okN = rubricVals.filter((v) => v >= 3).length;
    score.textContent = '检查 ' + okN + '/' + rubricVals.length;
    score.title = '目标 / 事实 / 可执行 / 结构 / 口吻 / 澄清：' + rubricVals.join(' / ');
  } else {
    score.textContent = isClarify ? '信息不足' : '已具体化';
  }
  const close = document.createElement('button');
  close.type = 'button'; close.className = 'cp-close';
  close.textContent = '✕'; close.title = '关闭';
  close.onclick = () => {
    cmpComposeFeedback('dismiss', { action: 'deep', style: style });
    cmpHideDeepPreview(); cmpUpdateHint();
  };
  head.appendChild(title); head.appendChild(styleTag); head.appendChild(score); head.appendChild(close);
  const meta = document.createElement('div');
  meta.className = 'cp-meta';
  const bits = [isClarify ? '先补充具体内容与操作方向' : '风格：' + styleLabel + (isAgg ? '（激进）' : '')];
  if (assumptions.length) bits.push('补了 ' + assumptions.length + ' 条假设');
  if (gaps.length) bits.push(gaps.length + ' 条待确认');
  if (facts.length) {
    const kinds = new Set(facts.map((f) => String((f && f.kind) || '')));
    const parts = [];
    if (kinds.has('workspace')) parts.push('工作目录');
    if (kinds.has('active_file') || kinds.has('selection')) parts.push('当前文件');
    if (Array.from(kinds).some((k) => k.indexOf('ref:') === 0)) parts.push('引用');
    if (kinds.has('session_memory') || kinds.has('recent_user')) parts.push('会话');
    bits.push('已带入 ' + (parts.join(' + ') || (facts.length + ' 条事实')));
  }
  if (warnings.length) bits.push(warnings.length + ' 条提示');
  if (d.judge && typeof d.judge === 'object') bits.push('独立评审');
  const ch = (d.changes && typeof d.changes === 'object') ? d.changes : null;
  const addedN = Number(ch && ch.added) || 0;
  const removedN = Number(ch && ch.removed) || 0;
  if (addedN || removedN) {
    const cp = [];
    if (addedN) cp.push('新增 ' + addedN + ' 行');
    if (removedN) cp.push('改写 ' + removedN + ' 行');
    bits.push(cp.join(' · '));
  }
  const metaBits = bits.length ? bits : ['未改动目标，只补了必要结构'];
  metaBits.forEach((t) => {
    const chip = document.createElement('span');
    chip.className = 'cp-meta-chip';
    chip.textContent = t;
    meta.appendChild(chip);
  });
  const text = document.createElement('div');
  text.className = 'cp-text';
  const blocks = [];
  let joinWith = '\n\n';
  if (!isClarify) {
    const raw = String(d.text || '');
    const paras = raw.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
    const parts = paras.length > 1 ? paras : raw.split('\n').map((x) => x.trim()).filter(Boolean);
    joinWith = paras.length > 1 ? '\n\n' : '\n';
    const list = parts.length ? parts : [raw];
    const beforeNorm = String(before || '').replace(/\s+/g, '');
    list.forEach((seg) => {
      const row = document.createElement('label');
      row.className = 'cp-block';
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.className = 'cp-check'; cb.checked = true;
      const body = document.createElement('div');
      body.className = 'cp-block-text';
      cpRenderBlock(body, seg);
      const key = seg.replace(/\s+/g, '').slice(0, 24);
      if (beforeNorm && key && !beforeNorm.includes(key)) row.classList.add('cp-new');
      row.appendChild(cb); row.appendChild(body);
      text.appendChild(row);
      blocks.push({ seg: seg, cb: cb });
    });
  } else {
    text.textContent = String(d.text || '');
  }
  const qs = isClarify && Array.isArray(d.questions)
    ? d.questions.map((q) => String(q || '').trim()).filter(Boolean).slice(0, 5) : [];
  let qbox = null;
  if (qs.length) {
    qbox = document.createElement('div');
    qbox.className = 'cp-questions';
    qs.forEach((q, i) => {
      const row = document.createElement('div');
      row.className = 'cp-q';
      row.textContent = (i + 1) + '. ' + q;
      qbox.appendChild(row);
    });
  }
  let answer = null;
  if (isClarify) {
    answer = document.createElement('textarea');
    answer.className = 'cp-answer';
    answer.placeholder = '补充回答（可逐条或合并写），然后点「带补充继续」';
    answer.rows = 3;
  }
  const notes = document.createElement('div');
  notes.className = 'cp-notes';
  if (assumptions.length || gaps.length || warnings.length) {
    const cap = document.createElement('div');
    cap.className = 'cp-notes-cap';
    cap.textContent = '补充说明';
    notes.appendChild(cap);
  }
  assumptions.forEach((a) => {
    const row = document.createElement('div');
    const b = document.createElement('b'); b.textContent = '按此理解：';
    row.appendChild(b); row.appendChild(document.createTextNode(String(a)));
    notes.appendChild(row);
  });
  gaps.forEach((g) => {
    const row = document.createElement('div');
    const b = document.createElement('b'); b.textContent = '待确认：';
    row.appendChild(b); row.appendChild(document.createTextNode(String(g)));
    notes.appendChild(row);
  });
  warnings.forEach((w) => {
    const row = document.createElement('div');
    const b = document.createElement('b'); b.textContent = '提示：';
    row.appendChild(b); row.appendChild(document.createTextNode(String(w)));
    notes.appendChild(row);
  });
  const acts = document.createElement('div');
  acts.className = 'cp-actions';
  const apply = document.createElement('button');
  apply.type = 'button'; apply.className = 'cp-apply'; apply.textContent = '应用';
  apply.onclick = () => {
    const inp = cmpInput();
    if (!inp || !_deepPreview) return;
    if (String(inp.value) !== String(_deepPreview.before)) {
      toast('输入已变化，未应用这次优化');
      cmpHideDeepPreview();
      return;
    }
    const prev = _deepPreview.before;
    const picked = blocks.filter((b) => b.cb.checked).map((b) => b.seg);
    if (!picked.length) { toast('至少选一段再应用'); return; }
    const next = picked.join(joinWith);
    _improveSeq++;                      // 作废在飞的优化请求
    inp.value = next;
    autoGrow(); cmpUpdateClear(); cmpUpdateHint(); cmpShowUndo(prev, 'deep');
    cmpComposeFeedback('apply', {
      action: 'deep', style: (_deepPreview.data || {}).style, prompt_version: (_deepPreview.data || {}).prompt_version,
      pipeline: (_deepPreview.data || {}).pipeline, selected: picked.length, total: blocks.length, pass: _deepPreview.pass,
      has_facts: Array.isArray((_deepPreview.data || {}).facts_used) && _deepPreview.data.facts_used.length > 0,
      input_chars: prev.length, output_chars: next.length,
    });
    cmpClearPrecheck();
    cmpHideDeepPreview();
    inp.focus();
  };
  const refine = document.createElement('button');
  refine.type = 'button'; refine.textContent = '再具体一点';
  if ((pass || 1) >= 2) { refine.disabled = true; refine.title = '最多两遍'; }
  refine.onclick = () => {
    if (!_deepPreview) return;
    cmpComposeFeedback('refine', {
      action: 'deep', style: style, prompt_version: (_deepPreview.data || {}).prompt_version,
      pipeline: (_deepPreview.data || {}).pipeline,
      pass: (pass || 1) + 1, input_chars: String(_deepPreview.before || '').length,
    });
    improveInput('deep', '', {
      refine: true, style: style, base: String((_deepPreview.data || {}).text || ''), pass: (pass || 1) + 1,
      before: _deepPreview.before, aggressive: isAgg,
    });
  };
  const trae = document.createElement('button');
  trae.type = 'button'; trae.textContent = 'Trae 扩写';
  if (isAgg) {
    trae.disabled = true;
    trae.title = '当前已是 Trae 扩写';
  } else {
    trae.title = '按 Trae 激进路线扩写为完整规格与需求清单';
    trae.onclick = () => {
      if (!_deepPreview) return;
      const inp = cmpInput();
      if (!inp || String(inp.value) !== String(_deepPreview.before)) {
        toast('输入已变化，请重新优化');
        cmpHideDeepPreview();
        return;
      }
      cmpComposeFeedback('refine', {
        action: 'deep', style: 'trae', prompt_version: (_deepPreview.data || {}).prompt_version,
        pipeline: (_deepPreview.data || {}).pipeline, pass: 1,
        input_chars: String(_deepPreview.before || '').length,
      });
      improveInput('trae', '', { before: _deepPreview.before, pass: 1, keepPreview: true });
    };
  }
  const cancel = document.createElement('button');
  cancel.type = 'button'; cancel.textContent = '取消';
  cancel.onclick = () => {
    cmpComposeFeedback('dismiss', { action: 'deep', style: style });
    cmpHideDeepPreview(); cmpUpdateHint();
  };
  if (isClarify) {
    const go = document.createElement('button');
    go.type = 'button'; go.className = 'cp-apply'; go.textContent = '带补充继续';
    go.onclick = () => {
      const extra = String((answer && answer.value) || '').trim();
      if (!extra) { toast('先用一句话补充缺失信息'); if (answer) answer.focus(); return; }
      const inp = cmpInput();
      if (!inp || !_deepPreview) return;
      _improveSeq++;
      inp.value = String(_deepPreview.before || '') + '\n\n补充回答：\n' + extra;
      autoGrow(); cmpUpdateClear(); cmpUpdateHint();
      cmpComposeFeedback('clarify_answer', {
        action: 'deep', style: style, pipeline: (_deepPreview.data || {}).pipeline,
      });
      cmpHideDeepPreview();
      improveInput('deep', '', { before: inp.value });
      inp.focus();
    };
    const know = document.createElement('button');
    know.type = 'button'; know.textContent = '知道了';
    know.onclick = () => {
      cmpComposeFeedback('clarify_ack', { action: 'deep', style: style });
      cmpHideDeepPreview(); cmpUpdateHint();
    };
    // 信息可能已经在上下文里：允许跳过澄清，直接按 Trae 分段扩写。
    const danger = String((d.decision && d.decision.reason) || '').indexOf('危险') >= 0;
    const forceBlocked = danger || (d.force_attempted && (d.force_failed || d.force_rewrite === false));
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'cp-skip';
    skip.textContent = '跳过补充，直接扩写';
    skip.title = '信息可能已在上下文里：按 Trae 分段扩写，未知项写成（待确认）';
    if (forceBlocked) {
      skip.disabled = true;
      skip.title = danger ? '该输入包含高风险操作，需先确认范围'
        : '模型仍认为信息不足，请补充关键项后再试';
    } else {
      skip.onclick = () => {
        if (!_deepPreview) return;
        const inp = cmpInput();
        if (!inp || String(inp.value) !== String(_deepPreview.before)) {
          toast('输入已变化，请重新优化');
          cmpHideDeepPreview();
          return;
        }
        cmpComposeFeedback('skip_clarify', {
          action: 'deep', style: style, prompt_version: (_deepPreview.data || {}).prompt_version,
          pipeline: (_deepPreview.data || {}).pipeline, input_chars: String(_deepPreview.before || '').length,
        });
        improveInput('deep', '', {
          style: 'trae', before: _deepPreview.before, pass: 1, forceRewrite: true, keepPreview: true,
        });
      };
    }
    acts.appendChild(go); acts.appendChild(skip); acts.appendChild(know);
  } else {
    acts.appendChild(apply); acts.appendChild(refine); acts.appendChild(trae); acts.appendChild(cancel);
  }
  box.appendChild(head); box.appendChild(meta);
  if (!(isClarify && qs.length)) box.appendChild(text);
  if (qbox) box.appendChild(qbox);
  if (answer) box.appendChild(answer);
  if (assumptions.length || gaps.length || warnings.length) box.appendChild(notes);
  box.appendChild(acts);
  box.classList.remove('hidden');
}
async function improveInput(action, targetLang, opts) {
  const o = opts || {};
  const inp = cmpInput();
  if (!inp) return;
  const isAggressive = action === 'trae';
  const isDeep = action === 'deep' || isAggressive;
  // 新一轮优化（非「再具体一点」）开始时，先撤掉上一张预览卡，避免和输入框内容错位。
  // 「跳过补充」保留旧预览：失败时用户还能回到原来的澄清问题。
  if ((!isDeep || !o.refine) && !o.keepPreview) cmpHideDeepPreview();
  const before = (isDeep && o.before != null) ? String(o.before) : inp.value;
  const text = (isDeep && o.base) ? String(o.base).trim() : inp.value.trim();
  if (!text) { toast('先输入一些内容，再用 AI 优化'); inp.focus(); return; }
  // 模型正在输出时也允许优化输入：/api/compose 是独立的轻量请求，
  // 不占用当前会话的流，也不会插进正在生成的那条回复里。
  const btn = $('#btn-improve');
  cmpImproveFx(btn, 'busy');
  const mine = ++_improveSeq;
  cmpSetHint(isDeep ? (isAggressive ? 'Trae 扩写中…' : '深度具体化中…') : 'AI 优化中…');
  try {
    const payload = {
      text: text, action: isAggressive ? 'deep' : (action || 'polish'), target_lang: targetLang || '',
    };
    if (typeof state !== 'undefined' && state.sessions && state.sessions.current) {
      payload.session_id = String(state.sessions.current);
    }
    if (isDeep) {
      payload.context = cmpDeepContext();
      if (o.refine) payload.refine = true;
      if (o.style) payload.style = o.style;
      if (isAggressive || o.aggressive) {
        payload.style = 'trae';
        payload.aggressive = true;
      }
      if (o.forceRewrite) payload.force_rewrite = true;
    } else if (/(这个|那个|它|上面|刚才|这段|这里)/.test(text)) {
      // 轻改默认不带上下文；只有指代不明且确实有当前文件 / 引用时才带最小事实。
      const lctx = cmpLightContext();
      if (lctx.active_file || lctx.refs.length) payload.context = lctx;
    }
    const r = await api('/api/compose', payload);
    if (mine !== _improveSeq) return;  // 期间又发起了新的优化 / 已按建议改写 / 已发送
    if (!r || !r.ok) { toast((r && (r.message || r.error)) || 'AI 优化失败', 'error'); cmpUpdateHint(); return; }
    const out = String(r.text || '').trim();
    if (!out) { toast('AI 没有返回内容', 'error'); cmpUpdateHint(); return; }
    if (inp.value !== before) {        // 等待期间用户自己改了内容：不能覆盖
      toast('输入已变化，这次优化没有应用');
      cmpUpdateHint();
      return;
    }
    if (isDeep) {
      if (isAggressive) r.aggressive = true;
      // 深改不直接覆盖：先给预览，应用时才写回输入框
      cmpShowDeepPreview(before, r, o.pass || 1);
      if (o.forceRewrite || isAggressive) {
        if (r.force_rewrite === false) {
          toast('该输入包含高风险操作，仍需先确认范围');
        } else if (r.force_failed) {
          toast('模型仍认为信息不足，已保留澄清；可补充关键项后再试');
        }
      }
      cmpSetHint((isAggressive || r.aggressive) ? 'Trae 扩写完成 · 在预览里确认' : '深度具体化完成 · 在预览里确认');
      cmpImproveFx(btn, 'done');
      return;
    }
    inp.value = out;
    autoGrow(); cmpUpdateClear();
    cmpClearPrecheck();
    cmpShowUndo(before, action || 'polish');
    cmpComposeFeedback('apply', {
      action: action || 'polish', prompt_version: r.prompt_version, input_chars: before.length, output_chars: out.length,
    });
    if (Array.isArray(r.warnings) && r.warnings.length) toast(r.warnings.slice(0, 2).map(String).join('；'));
    const delta = out.length - before.length;
    const deltaText = delta === 0 ? '字数不变' : (delta > 0 ? '+' + delta + ' 字' : delta + ' 字');
    cmpImproveFx(btn, 'done');
    if (r.intent) {
      const el = $('#composer-hint');
      if (el) el.innerHTML = '意图：' + escapeHtml(r.intent) + ' · 已优化（' + deltaText + '） · ' +
        '<button type="button" class="cmp-undo">撤销</button>';
      const b = el.querySelector('.cmp-undo');
      if (b) b.onclick = () => { inp.value = before; autoGrow(); cmpUpdateHint(); cmpUpdateClear(); inp.focus(); };
    }
    // 轻改后仍有缺信息：给一个直接进入深改的入口，不新增常驻按钮
    if (Array.isArray(r.gaps) && r.gaps.length) {
      const hint = $('#composer-hint');
      if (hint) {
        const deep = document.createElement('button');
        deep.type = 'button'; deep.className = 'cmp-deep';
        deep.textContent = '深度具体化';
        deep.onclick = () => improveInput('deep');
        hint.appendChild(document.createTextNode(' · '));
        hint.appendChild(deep);
      }
    }
  } catch (e) {
    if (mine === _improveSeq) toast('AI 优化失败：' + e, 'error');
    cmpUpdateHint();
  } finally {
    if (mine === _improveSeq) {
      cmpImproveFx(btn, '');           // 失败时也要退出 busy；done 由自己的 timer 收
      inp.focus();
    }
  }
}
/* ---------- 键盘（capture：抢在「Enter 发送」之前处理） ---------- */
function cmpKeydown(e) {
  // 输入法组词期间不抢 Enter / Tab / 方向键，让候选框先处理
  if (isImeComposing(e)) return;
  if (_popOpen) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); e.stopImmediatePropagation();
      cmpMove(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault(); e.stopImmediatePropagation();
      const it = _popItems[_popIndex];
      if (it && (it.kind === 'command' || it.kind === 'skill' || it.kind === 'deep_mode')) {
        if (_cmdCycle) {
          cmpCmdCycleMove(e.shiftKey ? -1 : 1);
          return;
        }
        if (e.shiftKey) {
          const idxs = cmpSelectablePopIndexes();
          if (idxs.length) {
            _popIndex = idxs[idxs.length - 1];
            cmpPaintPopSelection();
            cmpRenderInputOverlay();
          }
        }
        cmpCmdTabAccept();
        return;
      }
      cmpAccept(_popIndex);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      const cur = _popItems[_popIndex];
      const completion = cur && (cur.kind === 'command' || cur.kind === 'skill'
        || cur.kind === 'deep_mode' || cur.kind === 'history');
      if (completion) {
        // Enter 始终指向发送 / 执行，不用于选择补全候选（补全交给 Tab）
        cmpClosePop();
      } else {
        e.preventDefault(); e.stopImmediatePropagation();
        cmpAccept(_popIndex);
        return;
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopImmediatePropagation();
      cmpClosePop();
      return;
    }
  }
  // 蓝色选中态下按其它键：先把光标折叠到片段末尾（或按左右键折叠到对应端），再让浏览器走默认行为
  if (_cmdCycle && !/^(Shift|Control|Alt|Meta|CapsLock)$/.test(e.key)) {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault(); e.stopImmediatePropagation();
      cmpCmdCycleCollapse(e.key === 'ArrowLeft' ? 'start' : 'end');
      cmpClosePop();
      return;
    }
    if (e.key !== 'Tab' && e.key !== 'Enter' && e.key !== 'Escape'
        && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {
      cmpCmdCycleCollapse('end');
      cmpClosePop();
    }
  }
  // `/` 指令 + 内容：按 Enter 直接执行指令，而不是把整段当普通消息发给 AI
  if (e.key === 'Enter' && !e.shiftKey && !(typeof editTarget !== 'undefined' && editTarget)) {
    const inp0 = cmpInput();
    const parsed = inp0 && cmpParseCommandInput(inp0.value);
    if (parsed) {
      e.preventDefault();
      e.stopImmediatePropagation();
      cmpRunCommand(parsed.entry.cmd, parsed.entry.action, { viaEnter: true });
      return;
    }
  }
  // 正在修改历史消息时，Esc 先退出「修改」状态（再按一次才清空输入）
  if (e.key === 'Escape' && typeof editTarget !== 'undefined' && editTarget) {
    e.preventDefault(); e.stopImmediatePropagation();
    cancelEditTarget(false);
    return;
  }
  const hit = hkHit(e, ['composer']);
  if (!hit) return;
  const inp = cmpInput();
  if (hit.id === 'cmp.send') {                    // Ctrl/⌘+Enter：发送
    e.preventDefault(); e.stopImmediatePropagation();
    if (inp && inp.value.trim()) sendMessage();
    return;
  }
  if (hit.id === 'cmp.polish') {                  // Ctrl/⌘+I：AI 润色
    e.preventDefault(); e.stopImmediatePropagation();
    improveInput('polish');
    return;
  }
  if (hit.id === 'cmp.deep') {                    // Ctrl/⌘+Shift+I：深度具体化
    e.preventDefault(); e.stopImmediatePropagation();
    improveInput('deep');
    return;
  }
  if (hit.id === 'cmp.clear') {                   // Esc：有内容先清空
    if (inp && inp.value) {
      e.preventDefault(); e.stopImmediatePropagation();
      inp.value = ''; cmpHistoryReset(); autoGrow(); cmpUpdateHint(); cmpUpdateClear();
    }
    return;
  }
  if (hit.id === 'cmp.history' || hit.id === 'cmp.historyNext') {
    if (inp) {
      const editing = typeof editTarget !== 'undefined' && editTarget;
      const atHead = inp.selectionStart === 0 && inp.selectionEnd === 0;
      const browsing = _cmpHistIdx >= 0;
      const canPrev = !editing && (browsing || !inp.value.trim() || atHead);
      const canNext = !editing && browsing;
      const moved = hit.id === 'cmp.history'
        ? (canPrev && cmpHistoryNav(-1))
        : (canNext && cmpHistoryNav(1));
      if (moved) { e.preventDefault(); e.stopImmediatePropagation(); }
    }
    return;
  }
}
/* ---------- 粘贴优化 ---------- */
function cmpPaste(e) {
  const dt = e.clipboardData || window.clipboardData;
  if (!dt) return;
  // 剪贴板里是文件：交给 init.js 的图片 / 文档附件通道
  let hasFile = !!(dt.files && dt.files.length);
  if (!hasFile) {
    for (const it of (dt.items || [])) {
      if (it.kind === 'file') { hasFile = true; break; }
    }
  }
  if (hasFile) return;
  const txt = dt.getData('text') || '';
  if (!txt) return;
  // 长文本：收成输入框上方的轻量文本块，发送时并入正文（不生成文件、不上传）
  if (typeof shouldPasteAsBlock === 'function' && shouldPasteAsBlock(txt) && typeof attachPastedBlock === 'function') {
    e.preventDefault();
    attachPastedBlock(txt);
    return;
  }
  if (txt.length > CMP_LONG_TEXT) toast('粘贴内容较长（' + txt.length + ' 字），可考虑精简');
}
/* ---------- 拖文件到输入框 ---------- */
function bindComposerDrop(box, inp) {
  if (!box) return;
  const hasFiles = (e) => {
    const dt = e && e.dataTransfer;
    if (!dt) return false;
    if (dt.files && dt.files.length) return true;
    return Array.prototype.indexOf.call(dt.types || [], 'Files') >= 0;
  };
  // IDE 文件树拖拽：dragstart 时把沙箱相对路径记在 state.ideDrag
  const innerPath = (e) => {
    if (typeof state !== 'undefined' && state.ideDrag) return String(state.ideDrag);
    const dt = e && e.dataTransfer;
    const txt = dt ? String(dt.getData('text/plain') || '') : '';
    if (!txt || /^[a-z]+:\/\//i.test(txt) || txt.length > 300) return '';
    return txt.replace(/\\/g, '/');
  };
  const hasPayload = (e) => hasFiles(e) || !!innerPath(e);
  const clear = () => box.classList.remove('drag-over');
  box.addEventListener('dragenter', (e) => {
    if (!hasPayload(e)) return;
    e.preventDefault(); e.stopPropagation();
    box.classList.add('drag-over');
  });
  box.addEventListener('dragover', (e) => {
    if (!hasPayload(e)) return;
    e.preventDefault(); e.stopPropagation();
    try { e.dataTransfer.dropEffect = 'copy'; } catch (err) { /* 只影响光标样式 */ }
    box.classList.add('drag-over');
  });
  box.addEventListener('dragleave', (e) => {
    if (e.relatedTarget && box.contains(e.relatedTarget)) return;
    clear();
  });
  box.addEventListener('drop', (e) => {
    if (!hasPayload(e)) return;
    e.preventDefault(); e.stopPropagation();
    clear();
    // 内部文件树拖过来的：始终转成 # 引用。Electron 里这条拖拽已换成系统级真实文件
    // 拖拽（dataTransfer 里会同时带 Files），但引用比把整份文件塞进消息更轻。
    if (state.ideDrag || !hasFiles(e)) {
      // 内部文件树拖过来的：转成 # 引用 chip（文件或文件夹）
      const rel = innerPath(e);
      if (rel) {
        // 文件树在 4 层以内会出现在 _refFiles 里；更深的路径按扩展名判断，
        // 都没有扩展名就当文件夹（目录引用会展开成其中的文本文件）。
        const isFile = (_refFiles || []).indexOf(rel) >= 0 || /\.[A-Za-z0-9]{1,10}$/.test(rel);
        addCtxRef(isFile ? { type: 'file', path: rel } : { type: 'folder', path: rel });
        toast(isFile ? '已引用文件：' + rel : '已引用文件夹：' + rel + '/', 'success');
      }
      if (inp) inp.focus();
      return;
    }
    const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
    for (const f of files) {
      if (f.type && f.type.startsWith('image/')) attachImageBlob(f);
      else attachDocBlob(f);
    }
    if (inp) inp.focus();
  });
  window.addEventListener('dragend', clear);
  window.addEventListener('drop', clear);      // 拖到别处也清掉高亮
}
/* ---------- 初始化 ---------- */
function initComposer() {
  const inp = cmpInput();
  if (!inp) return;
  inp.addEventListener('input', () => {
    cmpHistoryReset();                 // 手动输入 / 删除：退出历史浏览
    _cmdCycle = null; _cmdSel = null;  // 内容被手动/程序化改写：退出 Tab 蓝色选中态
    cmpUpdateHint(); cmpUpdateClear(); cmpDetect(); cmpSchedulePrecheck();
    cmpRenderInputOverlay();
  });
  inp.addEventListener('click', () => {
    if (_cmdCycle) cmpClosePop();
    cmpDetect();
    cmpRenderInputOverlay();
  });
  inp.addEventListener('compositionstart', () => {
    _cmdComposing = true;
    cmpRenderInputOverlay();
  });
  inp.addEventListener('compositionend', () => {
    _cmdComposing = false;
    cmpDetect();
    cmpRenderInputOverlay();
  });
  inp.addEventListener('keydown', cmpKeydown, true);          // capture 阶段
  inp.addEventListener('paste', cmpPaste);
  inp.addEventListener('blur', () => setTimeout(cmpClosePop, 120));   // 稍延迟，让候选点击先生效
  bindComposerDrop(inp.closest('.composer-box'), inp);
  const clr = $('#btn-clear-input');
  if (clr) clr.onclick = () => {
    inp.value = ''; cmpClosePop();
    autoGrow(); cmpUpdateHint(); cmpUpdateClear(); inp.focus();
  };
  // 能力浮层「输入优化」：点击动作先收起浮层，再执行改写 / 深度预览
  const closeCapForImprove = () => {
    if (window.uiCap && typeof window.uiCap.close === 'function') window.uiCap.close();
  };
  const imp = $('#btn-improve');
  if (imp) imp.onclick = () => { closeCapForImprove(); improveInput('polish'); };
  const impDeep = $('#btn-improve-deep');
  if (impDeep) impDeep.onclick = () => { closeCapForImprove(); improveInput('deep'); };
  cmpUpdateHint();
  cmpUpdateClear();
  ensureRefSources();             // 记忆条目 + 沙箱文件（沙箱变了会在下次敲 # 时刷新）
  try { inp.focus(); } catch (e) { /* 忽略 */ }
}
/* 记录发送过的内容，供「历史补全」使用（不改变原发送逻辑） */
(function cmpHookSend() {
  const orig = window.sendMessage;
  if (typeof orig !== 'function') return;
  window.sendMessage = function () {
    const inp = cmpInput();
    if (inp && inp.value.trim()) {
      cmpRemember(inp.value.trim());
      cmpHistoryReset();               // 已发送：退出历史浏览，下一条从最新开始
      _improveSeq++;                 // 已发送：在飞的润色结果不能再回填输入框
      cmpHideDeepPreview();          // 预览卡也不能留到下一轮
    }
    return orig.apply(this, arguments);
  };
})();
