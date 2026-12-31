/* ============================================================
   Galgame_monster —— 前端逻辑
   ============================================================ */
'use strict';
const DRAFT_SID = '__draft__';    // 「新对话」的本地草案：发出第一条消息前不落库
/* 通用小工具：属性转义与语音 PCM 处理（大厅 / 设置页共用） */
function escAttr(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
// 线性插值重采样
function pcmResample(input, inRate, outRate) {
  if (!input.length || inRate === outRate) return input;
  const ratio = inRate / outRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}
// float32 [-1,1] → 16-bit 小端 PCM
function pcmEncodePcm16(f32) {
  const buf = new ArrayBuffer(f32.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
  }
  return buf;
}
function pcmConcatF32(chunks) {
  let total = 0;
  chunks.forEach((c) => { total += c.length; });
  const all = new Float32Array(total);
  let off = 0;
  chunks.forEach((c) => { all.set(c, off); off += c.length; });
  return all;
}
// 界面主题：浅色 / 深色 / 跟随系统（三套都属于现代扁平化）
// dark=深色底（用于图表配色 / color-scheme / 应用标题栏）；title=窗口标题栏底色
const THEME_META = {
  'light': { dark: false, title: '#ffffff' }, 'dark':  { dark: true,  title: '#141519' },
};
// 把任意历史值归一为当前支持的主题模式：light | dark | auto（旧 aurora 也迁到浅色）
function normalizeTheme(theme) {
  const t = String(theme || '').trim().toLowerCase();
  return t === 'dark' || t === 'auto' ? t : 'light';
}
// 系统是否偏好深色（无 matchMedia 的环境按浅色）
function systemPrefersDark() {
  try {
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch (e) {
    return false;
  }
}
// 把模式解析成实际渲染主题：auto 跟随系统，其余原样
function resolveTheme(theme) {
  const mode = normalizeTheme(theme);
  return mode === 'auto' ? (systemPrefersDark() ? 'dark' : 'light') : mode;
}
// 当前主题是否深色底（图表 / 图谱等需要按明暗配色的地方统一用这个判断）
function isDarkTheme() {
  const t = document.documentElement.getAttribute('data-theme');
  return !!(THEME_META[t] && THEME_META[t].dark);
}
/* 中文输入法组词保护：组词时按 Enter 是「确认候选字」，不能触发发送 / 搜索 / 提交。
   浏览器差异：多数情况下 e.isComposing 为 true；部分 Windows 输入法在
   compositionend 之后才派发 keydown，因此额外用 keyCode===229 和短暂标记兜底。 */
let __imeComposing = false;
document.addEventListener('compositionstart', () => { __imeComposing = true; }, true);
document.addEventListener('compositionend', () => {
  setTimeout(() => { __imeComposing = false; }, 0);
}, true);
function isImeComposing(e) {
  return __imeComposing || !!(e && (e.isComposing || e.keyCode === 229));
}
// 焦点是否在输入类元素里（快捷键让路判断用）
function isTypingTarget(el) {
  const t = el || document.activeElement;
  return !!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable));
}
const state = {
  config: null, profile: null, sessions: { current: null, sessions: [] },
  // 首页 / 草案状态下的 Agent 开关：还没有真实会话，先记在这里，
  // 第一条消息落库时随 /api/session/new 一起创建，不必先建一个空会话。
  draftAgent: { enabled: false, sandbox: '' }, streaming: false,
  stopping: false,           // 已点「停止」，正在等后端收尾（当前会话的派生值）
  streams: {},               // sid -> { host, row, stopping }：每个会话一条独立的流
  streamingSids: {},         // sid -> true：后端仍在跑的会话（刷新 / 后台恢复用）
  stoppingSids: {},          // sid -> true：已点停止、正在等收尾的会话
  compressingSids: {},       // sid -> true：正在压缩较早历史（发送 / 修改要排队）
  unread: {},                // sid -> true：在后台生成完、还没切回去看的会话
  acc: '',
  pendingImage: null,        // 待发送图片：第一张（兼容旧逻辑）
  pendingImages: [],         // 待发送图片列表：{ mime, b64, url }
  pendingDocs: [],           // 待发送文档列表：{ name, mime, b64, size, seq }（一次可带多个）
  pendingPastes: [],         // 待发送的长文本块：{ id, text }（不落盘、不走附件解析）
  pendingQuotes: [],         // 待发送引用：{ text }（只进本轮 prompt，不写入消息正文）
  pendingRefs: [],           // 待发送上下文（# 菜单）：{ type, path/title… }，发送时交给服务端取正文
  pendingPresets: {},
  kbChanged: null,           // AI 本轮写入知识库/记忆的变更 id（供图谱高亮，关闭弹窗即清）
  kbFamily: '',              // 当前主题筛选（空 = 全部）
  uiMode: 'solo',            // solo | ide | gal | hall
  ideTree: null,
  ideTreeSid: '',            // ideTree 属于哪个会话（切会话时缓存失效）
  ideTreeCache: new Map(),   // rel -> 该目录已加载的直接子项（目录树懒加载缓存）
  ideTreeRev: 0,             // 服务端目录树修订号（watcher 增量推送用）
  ideOpen: '',               // 当前打开的文件（沙箱内相对路径）
  ideDir: '',                // 当前选中的目录（新建时的默认父目录）
  ideClip: null,             // 文件树剪贴板：{ mode: 'copy' | 'cut', paths: [] }
  ideDirty: false,
  ideChanged: new Set(),     // AI 改动过、需要在文件树里高亮的文件
  ideGitMarks: {},           // 文件树 git 装饰：rel -> { ch: 'M'|'U'|…, cls: 'm'|'u'|… }
  ideGitDirs: {},            // 含改动的目录 -> 汇总状态类（文件夹行右侧的小圆点）
  // IDE 运行时字段：首次进入 IDE 前就需有默认值，否则点文件会因 undefined 抛错
  ideSide: 'explorer',
  ideSideHidden: false,      // 文件管理区（活动栏右侧）是否收起
  // 调试器：断点表 rel -> [line]；debugState 保存后端最近一次 stack/scopes
  ideBreakpoints: {}, debugActive: false, debugPaused: false, debugState: null, debugTimer: null, debugDecorations: [],
  ideTabList: [],            // 已打开的标签（沙箱内相对路径）
  ideCache: {},              // rel -> { text, enc }
  ideDirtyMap: {},           // rel -> 是否有未保存改动
  ideModels: {},             // rel -> Monaco model
  ideEditor: null,           // Monaco editor 实例
  ideMonaco: null,           // Monaco 命名空间
  ideMonacoDefaults: null,   // 从 VS Code 导入的编辑器默认项
  // 变更审阅（Trae 式）：同一轮同一文件合并为一条，diff 取第一次写入前的快照
  ideDiffs: {},              // rel -> undo token（兼容旧的单文件 diff 入口）
  ideReview: [],             // 待审阅：[{ path, tokens, baseToken, name, sid, adds, dels }]
  ideReviewPending: [],      // 本轮写入的临时条目；流式期间就提前并进 ideReview，回合结束按 sid 清空
  ideReviewIdx: 0,           // 当前审阅到第几条
  ideReviewSurface: '',      // 'ide' | 'modal'
  ideDiffEditor: null,       // IDE 内嵌 diff 编辑器
  ideDiffModels: null,
  ideReviewEditor: null,     // Solo 弹窗 diff 编辑器
  ideReviewModels: null,
  ideSettledTokens: {},      // token -> 'accepted' | 'undone'
  changeCards: [],           // 聊天流里的「文件改动声明」：{ row, items, el, open, sid }
  lastPlan: [],              // 最近一次 update_plan 的步骤（提示栏展开任务项用）
  sessionPlan: null,         // 当前会话最新的完整计划（右侧检查器「计划」页用）
  sessionPlanReview: '',     // 待审批计划卡的 rid（空 = 没有待审批）
  ideDiffDoc: null,          // IDE 内嵌审阅的合成文档（行号 / 折叠条定位）
  ideReviewDoc: null,        // Solo 弹窗里的同一份
  msgCache: {},              // sid -> { messages, msg_loaded_start }：切回会话先秒出内容
};
/* 会话消息缓存最多保留几份：开过的长会话太多会一直占内存。 */
const MSG_CACHE_MAX = 3;
function trimMsgCache() {
  if (!state.msgCache) return;
  const keys = Object.keys(state.msgCache);
  while (keys.length > MSG_CACHE_MAX) delete state.msgCache[keys.shift()];
}
/* 服务端只回最近 MSG_WINDOW 条消息（带 msg_total / msg_start）。
   前端把数组补齐成「全局下标」：老消息位置放 null，按下标访问的撤回 / 编辑 /
   版本预览等逻辑不用改；已展开过的旧消息优先保留，避免每次刷新回到 80 条。 */
/* opts.keepCurrent（默认 true）：只更新会话数据，不把界面切到服务端 current。
   只有「用户主动切会话 / 新建 / 删除 / 分支切换」这类显式导航才传 false。
   背景任务完成、/api/state 轮询、事件推送都走默认值，避免通知弹出的同时界面被切走。 */
function applySessionsPayload(payload, opts) {
  if (!payload || !Array.isArray(payload.sessions)) return payload;
  const keepCurrent = !(opts && opts.keepCurrent === false);
  const uiCurrent = (state.sessions && state.sessions.current) || '';
  if (!state.msgCache) state.msgCache = {};
  // 覆盖前先把「当前会话已加载的那份」收进缓存，否则流式 done / 轮询会把
  // 用户展开过的旧消息页丢掉（服务端每次只回最近 80 条）。
  const prevCur = (state.sessions && state.sessions.current) || '';
  if (prevCur && !state.msgCache[prevCur]) {
    const old = ((state.sessions && state.sessions.sessions) || []).find((x) => x.id === prevCur);
    if (old && Array.isArray(old.messages)) {
      state.msgCache[prevCur] = {
        messages: old.messages, msg_loaded_start: Number(old.msg_loaded_start) || 0,
      };
    }
  }
  trimMsgCache();
  payload.sessions.forEach((s) => {
    const incoming = Array.isArray(s.messages) ? s.messages : null;
    const total = Number(s.msg_total);
    if (!incoming) return;
    if (!Number.isFinite(total)) {
      s.msg_loaded_start = 0;
      return;
    }
    const newStart = Math.max(0, total - incoming.length);
    const cached = state.msgCache ? state.msgCache[s.id] : null;
    if (total === 0 && cached) delete state.msgCache[s.id];
    if (cached && Array.isArray(cached.messages) && cached.messages.length <= total
        && cached.messages.length >= incoming.length && newStart <= cached.messages.length) {
      // 已展开过更早的消息：保留前面的页，只覆盖（并补齐）尾部窗口
      cached.messages.length = total;
      for (let i = 0; i < incoming.length; i++) cached.messages[newStart + i] = incoming[i];
      s.messages = cached.messages;
      s.msg_loaded_start = Math.min(Number(cached.msg_loaded_start) || 0, newStart);
    } else if (newStart > 0) {
      s.messages = new Array(newStart).fill(null).concat(incoming);
      s.msg_loaded_start = newStart;
    } else {
      s.messages = incoming;
      s.msg_loaded_start = 0;
    }
  });
  // 服务端只给「它认为的 current」附带消息：另一端（手机 / 另一个窗口）切过会话后，
  // 本端 current 会拿到 messages:null。这里保留本端已加载的那份，别让内存消息被清空
  // —— 否则撤回 / 修改按 index 全部失效，只能刷新页面才能恢复。
  if (keepCurrent && uiCurrent && uiCurrent !== DRAFT_SID) {
    const row = payload.sessions.find((s) => s && s.id === uiCurrent);
    const prevRow = ((state.sessions && state.sessions.sessions) || []).find((s) => s && s.id === uiCurrent);
    if (row && !Array.isArray(row.messages) && prevRow && Array.isArray(prevRow.messages)) {
      row.messages = prevRow.messages;
      row.msg_loaded_start = Number(prevRow.msg_loaded_start) || 0;
    }
  }
  // 会话被删除后，缓存也跟着清掉，避免下次切回已经不存在的数据
  const alive = new Set(payload.sessions.map((s) => s.id));
  Object.keys(state.msgCache).forEach((k) => { if (!alive.has(k)) delete state.msgCache[k]; });
  state.sessions = payload;
  // 界面当前会话优先：除非调用方明确要求跟随服务端（切会话 / 新建 / 删除 / 恢复）
  if (keepCurrent && uiCurrent && (uiCurrent === DRAFT_SID || payload.sessions.some((s) => s.id === uiCurrent))) {
    payload.current = uiCurrent;
  }
  // 切会话时收掉旁注卡片并中止进行中的旁注（旁注不跨会话）
  if (prevCur && payload.current && payload.current !== prevCur && typeof window.asideOnSessionChange === 'function') {
    try { window.asideOnSessionChange(payload.current); } catch (e) { /* 旁注是可选功能 */ }
  }
  return payload;
}
/* 切走之前把当前会话已加载的消息留在内存里（最多 3 个），切回来先渲染。 */
function cacheLooseMessages() {
  const list = (state.sessions && state.sessions.sessions) || [];
  const s = list.find((x) => x.id === state.sessions.current);
  if (!s || !Array.isArray(s.messages)) return;
  if (!state.msgCache) state.msgCache = {};
  state.msgCache[s.id] = { messages: s.messages, msg_loaded_start: s.msg_loaded_start || 0 };
  trimMsgCache();
}
/* ---------------- HTTP ---------------- */
/* 429 / 额度不足：各服务商文案不统一，这里统一翻成「稍后重试 + 去哪儿检查」 */
function friendlyHttpError(msg, res) {
  const s = res && res.status;
  const text = String(msg || '');
  const limited = s === 429 || /rate.?limit|too many requests|insufficient_quota|quota.*exceeded|额度|限流/i.test(text);
  if (!limited) return '';
  let wait = '';
  try {
    const ra = res && res.headers && res.headers.get && res.headers.get('Retry-After');
    const sec = Number(ra);
    if (Number.isFinite(sec) && sec > 0) wait = '约 ' + Math.ceil(sec) + ' 秒后重试';
  } catch (e) { /* 忽略 */ }
  const detail = text && !/^请求失败/.test(text) ? text : '';
  return '请求被限流或额度不足'
    + (detail ? '：' + detail : '')
    + (wait ? '；' + wait : '；可稍后重试，或到「设置 → 模型接入」检查额度 / 密钥');
}
/* fetch 层失败判定（UX-08）：网络断开 / 服务未启动 / 连接被拒。
   主动取消与超时不在这里算（它们是调用方行为 / 单接口慢，不代表服务离线）。 */
function _gmIsNetError(e) {
  if (!e) return false;
  if (e.name === 'AbortError') return false;
  if (e instanceof TypeError) return true;
  return /failed to fetch|load failed|networkerror|network request failed|fetch failed|err_connection|econnrefused/i
    .test(String(e.message || ''));
}
/* 把 HTTP 失败翻译成「能看懂 + 知道去哪儿检查」的文案。
   全站的失败提示都从 api() 出去，所以引导性文案在这里统一加，而不是让每个调用点各自拼。 */
async function api(path, body, opts) {
  const method = (opts && opts.method) || 'POST';
  // 长任务（压缩 / 重建索引 / 翻译导出 / 备份）不设超时；其余 30 秒兜底，避免请求悬挂。
  const SLOW = ['/api/storage/', '/api/codeindex/reindex', '/api/reader/translate',
                '/api/reader/export', '/api/reader/open', '/api/backup/', '/api/work/assist', '/api/kb/'];
  const slow = SLOW.some((p) => String(path).indexOf(p) === 0);
  const timeout = (opts && opts.timeout != null) ? Number(opts.timeout) : (slow ? 0 : 30000);
  // 开发者模式「记录 API 调用」开关：只在解锁且打开 flag 时由 dev.js 注入钩子
  const devLog = (typeof window !== 'undefined' && typeof window.gmDevLogApi === 'function') ? window.gmDevLogApi : null;
  const devNow = () => ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now());
  const devT0 = devLog ? devNow() : 0;
  const caller = opts && opts.signal;
  let ctrl = null;
  let timer = 0;
  let signal = caller;
  if (timeout > 0) {
    ctrl = new AbortController();
    timer = setTimeout(() => { try { ctrl.abort(); } catch (e) { /* 已结束 */ } }, timeout);
    if (!caller) {
      signal = ctrl.signal;
    } else if (typeof AbortSignal !== 'undefined' && AbortSignal.any) {
      signal = AbortSignal.any([caller, ctrl.signal]);
    } else {
      caller.addEventListener('abort', () => { try { ctrl.abort(); } catch (e) { /* 已结束 */ } },
        { once: true });
      signal = ctrl.signal;
    }
  }
  try {
    const res = await fetch(path, {
      method, headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: method === 'GET' ? undefined : JSON.stringify(body || {}), signal: signal,
    });
    // 只要拿到 HTTP 响应（哪怕是 4xx / 5xx）就说明本机服务可达，离线横幅自动收起
    if (window.gmNetStatus && typeof window.gmNetStatus.reportSuccess === 'function') {
      try { window.gmNetStatus.reportSuccess(); } catch (e2) { /* 状态提示失败不影响请求 */ }
    }
    if (res.ok) {
      const data = await res.json();
      if (devLog) devLog(path, method, res.status, devNow() - devT0);
      return data;
    }
    let msg = '';
    let payload = null;
    try {
      const j = await res.json();                     // 服务端通常带 error / message
      payload = j;
      if (j && (j.message || j.error)) msg = String(j.message || j.error);
    } catch (e) { /* 响应不是 JSON（如 500 页面）→ 走下面的状态码推断 */ }
    const friendly = friendlyHttpError(msg, res);
    if (friendly) {
      msg = friendly;
    } else if (!msg) {
      const s = res.status;
      if (s === 401 || s === 403) msg = '鉴权失败：密钥无效或未授权（去「设置 → 模型接入」检查）';
      else if (s === 404) msg = '接口不存在：服务端版本与前端不匹配';
      else if (s === 409) msg = '操作冲突：同一会话可能已有任务在执行';
      else if (s === 413) msg = '内容过大：请精简后重试';
      else if (s >= 500) msg = '服务端出错：可稍后重试，或查看控制台日志';
      else msg = '请求失败';
      msg += '（HTTP ' + s + '）';
    }
    const err = new Error(msg);
    // Phase 2：保留结构化错误（code/status/body），审阅动作据此展示并决定是否回退旧接口
    try {
      err.status = res.status;
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        err.body = payload;
        if (payload.code) err.code = String(payload.code);
        if (payload.failed) err.failed = payload.failed;
      }
    } catch (e) { /* 冻结对象等极端情况忽略 */ }
    throw err;
  } catch (e) {
    if (devLog) devLog(path, method, (e && e.status) || 0, devNow() - devT0, (e && e.message) || String(e));
    if (e && e.name === 'AbortError') {
      if (caller && caller.aborted) throw e;          // 调用方主动取消
      throw new Error('请求超时：服务端 ' + Math.round(timeout / 1000) + ' 秒内没有响应');
    }
    // fetch 层失败（网络中断 / 本机服务未启动 / 连接被拒）：交给离线横幅并自动重连
    if (_gmIsNetError(e) && window.gmNetStatus && typeof window.gmNetStatus.reportFailure === 'function') {
      try { window.gmNetStatus.reportFailure(e); } catch (e2) { /* 状态提示失败不影响报错 */ }
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
/* ---------------- Toast：底部堆叠 ----------------
   最多同时 3 条；同一句短时间内只累加计数（×2 / ×3），点一下即可关掉。
   UX-05：悬停 / 键盘聚焦 / 页面不可见时暂停倒计时；恢复后按剩余时间继续；
   底部有剩余时间进度条；带「撤销」语义的操作至少停留 9 秒且聚焦不消失；
   错误同时记入通知中心的「系统」筛选，避免 8 秒后无处回看。 */
const TOAST_MAX = 3;
// 应用内轻提示停留时长：1.8 秒读不完一句长文案，放到 5 秒（点击可提前关闭）
const TOAST_MS = 5000;
const TOAST_MS_OK = 2400;      // 成功提示（已复制等）扫一眼就够，别长时间挡住视线
const TOAST_MS_ACTION = 8000;  // 带操作按钮（重试 / 撤销等）给足阅读与点击时间
const TOAST_MS_UNDO = 9000;    // 可撤销提示：留出反悔窗口
const _toastRecs = new Map();          // key -> { el, n, timer, key, ... }
function _toastStack() {
  let s = $('#toast-stack');
  if (!s) {
    s = document.createElement('div');
    s.id = 'toast-stack';
    s.className = 'toast-stack';
    s.setAttribute('role', 'status');
    s.setAttribute('aria-live', 'polite');
    document.body.appendChild(s);
  }
  return s;
}
function _toastUserPaused(rec) {
  return !!(rec && (rec.hover || rec.focus));
}
function _toastPause(rec) {
  if (!rec || rec.timer === 0) return;
  clearTimeout(rec.timer);
  rec.timer = 0;
  rec.remain = Math.max(0, (rec.due || Date.now()) - Date.now());
  if (rec.el) rec.el.classList.add('paused');
}
function _toastResume(rec) {
  if (!rec || rec.closed || rec.timer !== 0) return;
  if (rec.remain <= 0) { _dismissToast(rec); return; }
  rec.due = Date.now() + rec.remain;
  rec.timer = setTimeout(() => _dismissToast(rec), rec.remain);
  if (rec.el) rec.el.classList.remove('paused');
}
/* 按「悬停 / 聚焦 / 页面可见性」统一决定该暂停还是继续 */
function _toastSyncPause(rec) {
  if (!rec || rec.closed) return;
  const hidden = typeof document !== 'undefined' && document.hidden;
  if (_toastUserPaused(rec) || hidden) _toastPause(rec);
  else _toastResume(rec);
}
function _toastRestart(rec, ms) {
  if (!rec) return;
  if (rec.timer) clearTimeout(rec.timer);
  rec.timer = 0;
  rec.remain = ms;
  const bar = rec.el && rec.el.querySelector('.toast-progress i');
  if (bar) {
    bar.style.animation = 'none';
    void bar.offsetWidth;
    bar.style.animation = '';
    bar.style.animationDuration = ms + 'ms';
  }
  if (_toastUserPaused(rec) || (typeof document !== 'undefined' && document.hidden)) {
    if (rec.el) rec.el.classList.add('paused');
    return;
  }
  _toastResume(rec);
}
function _dismissToast(rec) {
  if (!rec || !rec.el || rec.closed) return;
  rec.closed = true;
  clearTimeout(rec.timer);
  rec.timer = 0;
  if (_toastRecs.get(rec.key) === rec) _toastRecs.delete(rec.key);
  const el = rec.el;
  if (el.classList.contains('leaving')) return;
  el.classList.remove('show');
  el.classList.add('leaving');
  setTimeout(() => el.remove(), 220);
}
if (typeof document !== 'undefined') {
  // 页面隐藏（切到别的应用 / 最小化）时暂停全部 Toast，回来再按剩余时间继续
  document.addEventListener('visibilitychange', () => {
    _toastRecs.forEach((rec) => _toastSyncPause(rec));
  });
}
function toast(msg, type, opts) {
  const text = String(msg == null ? '' : msg);
  if (!text) return;
  const o = (opts && typeof opts === 'object') ? opts : {};
  let act = (o.action && o.action.label && typeof o.action.run === 'function') ? o.action : null;
  if (!act && typeof o.onUndo === 'function') act = { label: String(o.undoLabel || '撤销'), run: o.onUndo };
  const undo = !!o.undo || !!o.onUndo;
  const kind = (type === 'success' || type === 'ok') ? 'ok'
             : ((type === 'error' || type === 'err') ? 'err' : '');
  const duration = Number(o.duration) || (act ? (undo ? TOAST_MS_UNDO : TOAST_MS_ACTION)
    : (kind === 'ok' ? TOAST_MS_OK : TOAST_MS));
  const key = kind + '|' + (act ? String(act.label) : '') + '|' + text;
  const stack = _toastStack();
  const prev = _toastRecs.get(key);
  if (prev && prev.el.isConnected && !prev.el.classList.contains('leaving')) {
    prev.n += 1;                       // 去重：同一句只累加次数，不再刷屏
    const c = prev.el.querySelector('.toast-count');
    if (c) { c.textContent = '×' + prev.n; c.hidden = false; }
    _toastRestart(prev, duration);
    return;
  }
  // 超出上限：先送走最旧的一条（正在退场的不计入）
  while (stack.querySelectorAll('.toast-item:not(.leaving)').length >= TOAST_MAX) {
    const oldest = stack.querySelector('.toast-item:not(.leaving)');
    if (oldest && oldest._rec) _dismissToast(oldest._rec);
    else if (oldest) oldest.remove();
    else break;
  }
  const el = document.createElement('div');
  el.className = 'toast-item' + (kind ? ' ' + kind : '') + (undo ? ' is-undo' : '');
  const msgEl = document.createElement('span');
  msgEl.className = 'toast-msg';
  msgEl.textContent = text;
  const cnt = document.createElement('span');
  cnt.className = 'toast-count';
  cnt.textContent = '×1';
  cnt.hidden = true;
  el.appendChild(msgEl);
  el.appendChild(cnt);
  const rec = { el, n: 1, timer: 0, key, remain: duration, due: 0, hover: false, focus: false, closed: false };
  el._rec = rec;
  if (act) {
    // 错误 / 提示的「下一步」动作（如重试）：独立按钮可点击、可 Tab 聚焦
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-act' + (undo ? ' is-undo' : '');
    btn.textContent = String(act.label);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      _dismissToast(rec);
      try { act.run(); }
      catch (err) { toast('操作失败：' + (err && err.message ? err.message : err), 'error'); }
    });
    el.appendChild(btn);
  }
  // 剩余时间视觉提示：底部细进度条，暂停时同步停住
  const prog = document.createElement('span');
  prog.className = 'toast-progress';
  prog.setAttribute('aria-hidden', 'true');
  const bar = document.createElement('i');
  bar.style.animationDuration = duration + 'ms';
  prog.appendChild(bar);
  el.appendChild(prog);
  if (kind === 'err') {
    // 错误不能只靠 polite 队列：读屏应当立刻打断；同时给键盘用户一个关闭点
    el.setAttribute('role', 'alert');
    el.setAttribute('aria-live', 'assertive');
    el.tabIndex = 0;
    el.title = '按 Enter 或 Esc 关闭';
  }
  // 悬停 / 聚焦暂停倒计时；带操作按钮的 Toast 在聚焦期间不会消失
  el.addEventListener('mouseenter', () => { rec.hover = true; _toastSyncPause(rec); });
  el.addEventListener('mouseleave', () => { rec.hover = false; _toastSyncPause(rec); });
  el.addEventListener('focusin', () => { rec.focus = true; _toastSyncPause(rec); });
  el.addEventListener('focusout', (e) => {
    if (e.relatedTarget && el.contains(e.relatedTarget)) return;
    rec.focus = false;
    _toastSyncPause(rec);
  });
  el.addEventListener('click', () => _dismissToast(rec));
  el.addEventListener('keydown', (e) => {
    if (kind !== 'err') return;
    if (e.target !== el) return;            // 内层「重试」等按钮自己处理键盘激活
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      _dismissToast(rec);
    }
  });
  stack.appendChild(el);
  _toastRecs.set(key, rec);
  void el.offsetWidth;                 // 强制重排，保证从隐藏态开始播入场过渡
  el.classList.add('show');
  _toastResume(rec);
  // 错误持久化：同一句会由通知中心自行合并；重试动作可在通知中心再次触发
  if (kind === 'err' && typeof window.gmRecordSystemError === 'function') {
    try { window.gmRecordSystemError(text, act ? { label: act.label, run: act.run } : null); } catch (e) { /* 忽略 */ }
  }
}
/* ============================================================
   gm-status：统一保存状态（保存中… / 已保存 HH:MM / 未保存 / 保存失败·点击重试）
   ------------------------------------------------------------
   各模块的保存状态位统一调用，样式走 .gm-status 与 .is-* 修饰类。
   state：idle | saving | saved | dirty | error | offline | conflict
   opts：{ text, at, title, retry }（retry 仅在 error/offline 时挂点击与键盘重试）
   ============================================================ */
const GM_STATUS_TEXT = {
  idle: '', saving: '保存中…', saved: '已保存', dirty: '未保存',
  error: '保存失败 · 点击重试', offline: '保存失败 · 点击重试', conflict: '有冲突',
};
function gmStatusSet(el, state, opts) {
  if (!el) return;
  const o = opts || {};
  const st = state || 'idle';
  const mapped = (st === 'offline') ? 'error' : st;
  el.classList.add('gm-status');
  ['idle', 'saving', 'saved', 'dirty', 'error', 'conflict', 'is-retry'].forEach((k) => {
    el.classList.remove('is-' + k);
  });
  el.classList.add('is-' + mapped);
  let text = o.text != null ? String(o.text) : (GM_STATUS_TEXT[st] || '');
  if (st === 'saved' && o.text == null) {
    const d = (o.at instanceof Date) ? o.at : new Date(Number.isFinite(o.at) ? o.at : Date.now());
    const p = (n) => String(n).padStart(2, '0');
    text = '已保存 ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  el.textContent = text;
  if (o.title != null) el.title = String(o.title);
  const retryable = (st === 'error' || st === 'offline' || st === 'conflict') && typeof o.retry === 'function';
  if (retryable) {
    el.classList.add('is-retry');
    el.setAttribute('role', 'button');
    el.setAttribute('tabindex', '0');
    el.onclick = () => o.retry();
    el.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); o.retry(); }
    };
  } else if (el.classList.contains('is-retry') || el.classList.contains('gm-status')) {
    el.classList.remove('is-retry');
    if (el.getAttribute('role') === 'button') el.removeAttribute('role');
    if (el.getAttribute('tabindex') === '0') el.removeAttribute('tabindex');
    el.onclick = null;
    el.onkeydown = null;
  }
  if (!text) el.classList.add('hidden');
  else el.classList.remove('hidden');
}
window.gmStatusSet = gmStatusSet;
/* 一次性入场动画：先摘类、强制重排、再加回。
   同一目标连续切换两次时，不加这一步第二次不会有动画。 */
function replayEnter(el, cls) {
  if (!el) return;
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}
/* ---------- 折叠栏过渡（通用） ----------
   适用于「根节点靠一个类控制折叠、内容体在收起时 display:none」的结构。
   用实测高度 + WAAPI 做 max-height 动画：auto 高度、内部可滚动都适用，不写死高度。
   root：折叠类所在的根；body：被收起的内容体；open：目标状态。
   opts.cls：折叠类名（默认 collapsed）。
   opts.positive：类名表示「展开」而不是「收起」（如 .think 的 open）。
   动画期间给 body 一个内联 display 抵消 CSS 的 display:none，结束后清掉交还给 CSS。 */
function foldIsOpen(root, cls, positive) {
  if (!root) return false;
  if (root._foldAnim && typeof root._foldOpen === 'boolean') return root._foldOpen;
  const has = root.classList.contains(cls || 'collapsed');
  return positive ? has : !has;
}
function foldTransition(root, body, open, opts) {
  if (!root || !body) return;
  const o = opts || {};
  const cls = o.cls || 'collapsed';
  const positive = !!o.positive;
  const target = !!open;
  const setClass = (isOpen) => root.classList.toggle(cls, positive ? isOpen : !isOpen);
  const finish = () => {
    body.style.display = '';
    body.style.maxHeight = '';
    body.style.overflow = '';
    setClass(target);
    if (o.done) o.done(target);
  };
  const current = foldIsOpen(root, cls, positive);
  if (current === target) {
    if (!root._foldAnim) { setClass(target); if (o.done) o.done(target); }
    return;
  }
  // 打断上一段动画：先摘监听，否则 cancel 会按旧目标把类改回去
  const prev = root._foldAnim;
  if (prev) {
    prev.onfinish = null;
    prev.oncancel = null;
    try { prev.cancel(); } catch (e) { /* 忽略 */ }
    root._foldAnim = null;
  }
  root._foldOpen = target;
  body.style.display = '';
  body.style.maxHeight = '';
  body.style.overflow = '';
  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce || !body.animate) {
    setClass(target);
    if (o.done) o.done(target);
    return;
  }
  // 目标态先落到根上：caret / aria 等状态立即切换
  if (target) {
    setClass(true);
  } else {
    const disp = getComputedStyle(body).display;
    setClass(false);
    if (disp !== 'none') body.style.display = disp;   // 抵消 display:none，动画结束再撤
  }
  const h = Math.ceil(body.getBoundingClientRect().height);
  if (!h) { finish(); return; }
  body.style.overflow = 'hidden';
  const from = target ? 0 : h;
  const to = target ? h : 0;
  body.style.maxHeight = from + 'px';
  const anim = body.animate([{ maxHeight: from + 'px' }, { maxHeight: to + 'px' }],
    { duration: Math.max(0, Number(o.ms) || 220), easing: o.ease || 'cubic-bezier(.25,.8,.3,1)' });
  root._foldAnim = anim;
  anim.onfinish = () => {
    if (root._foldAnim === anim) root._foldAnim = null;
    finish();
  };
  anim.oncancel = () => {
    if (root._foldAnim === anim) root._foldAnim = null;
  };
}
// 「XX 失败」统一提示（等价于 toast('XX失败：' + e, 'error')）
function toastErr(what, e) {
  toast(what + '失败：' + e, 'error');
}
// 成功提示（带 ✓ 与短停留），用于保存 / 删除 / 提交等有明确结果的操作
function toastOk(msg) {
  toast(msg, 'success');
}
/* 轻量可观测：最近 200 条流式 / 恢复事件，供控制台或诊断排查。
   排查「空转 → 重连 → 续跑」这类问题时，可在控制台看 window.__gmStreamObs。 */
function gmObsLog(tag, data) {
  try {
    const arr = (window.__gmStreamObs = window.__gmStreamObs || []);
    arr.push({ t: Date.now(), tag: String(tag || ""), data: data || null });
    const limit = (typeof window.gmDevFlag === 'function' && window.gmDevFlag('stream_obs_verbose')) ? 2000 : 200;
    if (arr.length > limit) arr.splice(0, arr.length - limit);
  } catch (e) { /* 忽略 */ }
  try { console.log("[stream] " + tag, data || ""); } catch (e) { /* 忽略 */ }
}
/* Diff / 审阅性能探针（仅内存，不联网；控制台或基准脚本读取 window.__gmDiffPerf）。 */
window.__gmDiffPerf = (() => {
  const events = [];
  const now = () => ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now());
  return {
    events,
    mark(name, data) {
      const ev = Object.assign({ name: String(name), t: +now().toFixed(1) },
        data && typeof data === 'object' ? data : {});
      events.push(ev);
      if (events.length > 1000) events.splice(0, events.length - 1000);
      return ev;
    },
    reset() { events.length = 0; },
    summary() {
      const by = {};
      for (const e of events) {
        const s = by[e.name] || (by[e.name] = { count: 0, total_ms: 0, max_ms: 0 });
        s.count += 1;
        const ms = Number(e.ms) || 0;
        s.total_ms = +(s.total_ms + ms).toFixed(1);
        if (ms > s.max_ms) s.max_ms = ms;
      }
      return { schema: 1, generated_at: new Date().toISOString(), count: events.length, by };
    },
    export() { return { schema: 1, generated_at: new Date().toISOString(), events: events.map((e) => ({ ...e })) }; },
  };
})();
/* 平滑滚动也要尊重「减少动态效果」：reduce 时退化为瞬时定位。
   供 chat / reader / notes / 设置帮助等处的 scrollIntoView 复用。 */
const GM_SMOOTH = (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches)
  ? 'auto' : 'smooth';
/* 让 <div>/<span> 这类非交互元素也能用键盘操作（Tab 可达 + Enter/Space 触发）。
   项目里不少列表项 / 折叠头是 div + onclick，键盘用户原本完全够不着。 */
function makeClickable(el, fn, label) {
  if (!el) return el;
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  if (label) el.setAttribute('aria-label', label);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); fn(); }
  });
  return el;
}
/* 让浮层支持「按住标题栏拖动」：位移用 transform: translate 表达，不破坏原有的居中布局。
   用 pointer capture，指针移出窗口也能继续拖；松手保留位置，下次打开时由 showWithAnim 复位。 */
function makeDraggable(winEl, handleEl) {
  if (!winEl || !handleEl) return;
  let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
  const parse = (s) => {
    const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(s || '');
    return m ? [parseFloat(m[1]), parseFloat(m[2])] : [0, 0];
  };
  handleEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    // 标题栏里的控件不触发拖动；.settings-search 里的结果项是 div，
    // 不排除的话 pointerdown 会把指针捕获到标题栏，click 被重定向到标题栏，
    // 搜索结果的点击跳转永远收不到事件。
    if (e.target.closest('button, a, input, select, textarea, .tab, .settings-search')) return;
    const p = parse(winEl.style.transform);
    ox = p[0]; oy = p[1];
    sx = e.clientX; sy = e.clientY;
    dragging = true;
    winEl.style.animation = 'none';       // 关掉入场动画，避免与拖动的 transform 打架
    winEl.classList.add('dragging');
    try { if (handleEl.setPointerCapture) handleEl.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    e.preventDefault();
  });
  handleEl.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    let dx = ox + (e.clientX - sx), dy = oy + (e.clientY - sy);
    // 至少留 80px 在视口内，避免把窗口拖没
    const w = winEl.offsetWidth, h = winEl.offsetHeight;
    const maxX = Math.max(0, (window.innerWidth + w) / 2 - 80);
    const maxY = Math.max(0, (window.innerHeight + h) / 2 - 80);
    dx = Math.min(maxX, Math.max(-maxX, dx));
    dy = Math.min(maxY, Math.max(-maxY, dy));
    winEl.style.transform = 'translate(' + dx + 'px, ' + dy + 'px)';
  });
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    winEl.classList.remove('dragging');
    if (handleEl.releasePointerCapture && e.pointerId != null) {
      try { handleEl.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    }
  };
  handleEl.addEventListener('pointerup', end);
  handleEl.addEventListener('pointercancel', end);
}
// SVG 图标（图标库见 index.html 顶部的 #icon-sprite）；返回可直接塞进 innerHTML 的字符串
function icon(name, cls) {
  return '<svg class="ic' + (cls ? ' ' + cls : '') + '"><use href="#i-' + name + '"/></svg>';
}
/* ============================================================
   统一弹窗平台 gmDialog（UX-04）
   ------------------------------------------------------------
   全站确认 / 输入 / 危险操作统一走这里：
   - 站内外观（cf-mask / cf-card）+ role=dialog / aria-modal / 标题与描述关联；
   - 焦点陷阱：Tab 只在当前弹窗内循环；背景元素 inert，键盘 / 读屏都到不了背后；
   - 栈式管理：Esc 只关闭最顶层；关闭后焦点归还触发元素（或新栈顶）；
   - 危险操作默认聚焦「取消」，确认按钮由调用方给明确动词（如「删除 3 个文件」）；
   - 窄屏自动退化为底部抽屉（.gm-dialog-mask 在媒体查询里贴底）。
   API：
     gmDialog.confirm(message | opts)          → Promise<boolean>
     gmDialog.prompt(message, def, opts)       → Promise<string|null>
     gmDialog.sheet(opts)                      → Promise<boolean>（强制底部抽屉样式）
   opts：{ title, message/body, detail, okText, cancelText, danger, tone,
           label, sheet, requireInput, placeholder, validate }
   appConfirm / appPrompt 保留为兼容包装。
   ============================================================ */
const gmDialog = (function () {
  const stack = [];
  let inerted = [];
  let seq = 0;
  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),'
    + 'select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  function focusables(root) {
    return Array.from(root.querySelectorAll(FOCUSABLE)).filter((el) => el.getClientRects().length);
  }
  function top() { return stack.length ? stack[stack.length - 1] : null; }
  /* 背景 inert：只保留栈顶弹窗可达；关掉后恢复原样（只清我们自己加过的）。 */
  function syncBackground() {
    inerted.forEach((el) => { try { el.removeAttribute('inert'); } catch (e) { /* 忽略 */ } });
    inerted = [];
    const cur = top();
    if (!cur) return;
    Array.from(document.body.children).forEach((el) => {
      if (el === cur.mask) return;
      if (!el.hasAttribute('inert')) {
        el.setAttribute('inert', '');
        inerted.push(el);
      }
    });
  }
  function focusInitial(item) {
    try {
      if (item.initial === 'input' && item.input) item.input.focus();
      else if (item.initial === 'cancel') item.no.focus();
      else item.yes.focus();
    } catch (e) { /* 忽略 */ }
  }
  function normalize(a, extra) {
    const o = (a && typeof a === 'object') ? Object.assign({}, a) : Object.assign({}, extra || {});
    if (typeof a === 'string' || a == null) o.message = String(a == null ? '' : a);
    if (o.body != null && o.message == null) o.message = String(o.body);
    if (o.message == null) o.message = '';
    return o;
  }
  function openDialog(o, mode) {
    return new Promise((resolve) => {
      const idBase = 'gm-dlg-' + (++seq);
      const danger = !!o.danger || o.tone === 'danger';
      const mask = document.createElement('div');
      mask.className = 'cf-mask gm-dialog-mask' + (o.sheet ? ' is-sheet' : '');
      mask.setAttribute('data-gm-dialog', String(seq));
      const card = document.createElement('div');
      card.className = 'cf-card gm-dialog' + (danger ? ' is-danger' : '') + (mode === 'prompt' ? ' is-prompt' : '');
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      if (o.title) {
        const h = document.createElement('h3');
        h.className = 'gm-dialog-title';
        h.id = idBase + '-title';
        h.textContent = String(o.title);
        card.appendChild(h);
        card.setAttribute('aria-labelledby', h.id);
      } else {
        card.setAttribute('aria-label', String(o.label || (danger ? '危险操作确认' : (mode === 'prompt' ? '输入' : '确认'))));
      }
      const text = document.createElement('div');
      text.className = 'cf-text gm-dialog-text';
      text.id = idBase + '-body';
      text.textContent = String(o.message || '');
      card.appendChild(text);
      card.setAttribute('aria-describedby', text.id);
      if (o.detail) {
        const d = document.createElement('div');
        d.className = 'gm-dialog-detail';
        d.textContent = String(o.detail);
        card.appendChild(d);
      }
      let input = null;
      if (mode === 'prompt' || o.requireInput) {
        input = document.createElement('input');
        input.type = 'text';
        input.className = 'field-input gm-dialog-input';
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.setAttribute('aria-label', mode === 'prompt' ? String(o.message || '输入') : String(o.requireInputLabel || ('输入「' + o.requireInput + '」确认')));
        if (mode === 'prompt') input.value = String(o.defaultValue == null ? '' : o.defaultValue);
        if (o.placeholder) input.placeholder = String(o.placeholder);
        card.appendChild(input);
      }
      const acts = document.createElement('div');
      acts.className = 'cf-actions gm-dialog-actions';
      const no = document.createElement('button');
      no.type = 'button';
      no.className = 'cf-no gm-dialog-cancel';
      no.textContent = String(o.cancelText || '取消');
      const yes = document.createElement('button');
      yes.type = 'button';
      yes.className = 'cf-yes gm-dialog-ok' + (danger ? ' danger' : '');
      yes.textContent = String(o.okText || '确定');
      acts.appendChild(no);
      acts.appendChild(yes);
      card.appendChild(acts);
      mask.appendChild(card);
      document.body.appendChild(mask);

      let close;
      const item = {
        mask, card, input, no, yes, mode,
        initial: (mode === 'prompt' || o.requireInput) ? 'input' : (danger ? 'cancel' : 'ok'),
        prevFocus: document.activeElement,
        closed: false,
        close: (v, c) => close(v, c),
      };
      function syncOk() {
        if (!o.requireInput || !input) return;
        const need = String(o.requireInput);
        yes.disabled = input.value.trim() !== need;
      }
      close = function (value, cancelled) {
        if (item.closed) return;
        item.closed = true;
        const i = stack.indexOf(item);
        if (i >= 0) stack.splice(i, 1);
        item.mask.remove();
        syncBackground();
        // 弹窗关掉后若还有下层浮层打开，交给浮层管理器重新同步背景 inert（UX-09）
        if (!top() && window.gmOverlay && typeof window.gmOverlay.sync === 'function') {
          try { window.gmOverlay.sync(); } catch (e2) { /* 同步失败不影响关闭 */ }
        }
        const nxt = top();
        if (nxt) {
          setTimeout(() => focusInitial(nxt), 0);
        } else if (item.prevFocus && document.contains(item.prevFocus) && typeof item.prevFocus.focus === 'function') {
          try { item.prevFocus.focus(); } catch (e) { /* 元素可能已经不在文档里 */ }
        }
        if (mode === 'prompt') resolve(cancelled ? null : String(input ? input.value : ''));
        else resolve(cancelled ? false : !!value);
      };
      // 连续弹同类确认时，旧的那个按「取消」收尾，避免 Promise 一直悬着
      const prev = top();
      if (prev && o.exclusive !== false && prev.close) prev.close(null, true);
      stack.push(item);
      syncBackground();
      no.onclick = () => close(null, true);
      yes.onclick = () => {
        if (yes.disabled) return;
        if (typeof o.validate === 'function') {
          const err = o.validate(mode === 'prompt' ? String(input ? input.value : '') : true);
          if (err) {
            const errEl = card.querySelector('.gm-dialog-err') || document.createElement('div');
            errEl.className = 'gm-dialog-err';
            errEl.setAttribute('role', 'alert');
            errEl.textContent = String(err);
            if (!errEl.parentNode) card.insertBefore(errEl, acts);
            if (input) input.focus();
            return;
          }
        }
        close(true, false);
      };
      mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(null, true); });
      if (input) {
        input.addEventListener('input', syncOk);
        input.addEventListener('keydown', (e) => {
          if (isImeComposing(e)) return;
          if (e.key === 'Enter') { e.preventDefault(); if (!yes.disabled) yes.click(); }
        });
        syncOk();
      }
      setTimeout(() => focusInitial(item), 20);
    });
  }
  /* 全局键盘：Esc 只关最上层；Tab 困在当前弹窗内。注册早于业务模块，
     用 stopImmediatePropagation 阻止下层（设置弹窗等）的 Esc 处理抢先关闭。 */
  document.addEventListener('keydown', (e) => {
    const cur = top();
    if (!cur) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      cur.close(null, true);
      return;
    }
    if (e.key === 'Tab') {
      const f = focusables(cur.card);
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (!f.length) { e.preventDefault(); return; }
      const first = f[0];
      const last = f[f.length - 1];
      const active = document.activeElement;
      if (!cur.card.contains(active)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    }
  }, true);
  return {
    confirm(a, b) { return openDialog(normalize(a, b), 'confirm'); },
    sheet(a, b) { const o = normalize(a, b); o.sheet = true; return openDialog(o, 'confirm'); },
    prompt(a, defaultValue, b) {
      let o;
      if (a && typeof a === 'object') o = normalize(a);
      else o = normalize(a, b);
      if (a && typeof a === 'object') { if (o.defaultValue == null && o.value != null) o.defaultValue = o.value; }
      else if (defaultValue != null) o.defaultValue = defaultValue;
      return openDialog(o, 'prompt');
    },
    isOpen() { return stack.length > 0; },
    closeTop() { const t = top(); if (t) t.close(null, true); },
  };
})();
window.gmDialog = gmDialog;
/* 站内确认框：替代原生 confirm —— 兼容包装，统一委托给 gmDialog。
   返回 Promise<boolean>；连续调用时上一个按「取消」收尾，避免 Promise 悬着。 */
function appConfirm(message, opts) {
  return gmDialog.confirm(message, opts);
}
/* 站内输入框：Electron 不支持 window.prompt()，统一委托给 gmDialog.prompt。
   返回 Promise<string|null>：点「确定」得到原始输入，取消 / 关闭 / Esc / 点遮罩得到 null。 */
function appPrompt(message, defaultValue, opts) {
  return gmDialog.prompt(message, defaultValue, opts);
}
/* UX-17 流式输出节流朗读：独立 polite 区域，约每 2.5 秒播报最近一段正文，
   不跟着每个 delta / 每一帧刷屏；后台标签页不播报。 */
(function () {
  let lastAt = 0;
  let timer = 0;
  let pending = '';
  function region() {
    if (typeof document === 'undefined') return null;
    let el = document.getElementById('sr-stream');
    if (!el) {
      el = document.createElement('span');
      el.id = 'sr-stream';
      el.className = 'gm-sr-only';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      el.setAttribute('aria-atomic', 'true');
      document.body.appendChild(el);
    }
    return el;
  }
  function flush() {
    timer = 0;
    if (typeof document !== 'undefined' && document.hidden) { pending = ''; return; }
    const el = region();
    const text = pending;
    pending = '';
    if (!el || !text) return;
    lastAt = Date.now();
    el.textContent = '';
    el.textContent = text;
  }
  window.gmAnnounceStream = function (text) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s) return;
    const snip = s.length > 80 ? s.slice(s.length - 80) : s;
    pending = 'AI 正在输出：' + snip;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (timer) return;
    const wait = Math.max(400, 2500 - (Date.now() - lastAt));
    timer = setTimeout(flush, wait);
  };
})();
