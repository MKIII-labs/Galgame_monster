'use strict';
/* ============================================================
   自主推送：常驻通道（/api/events）+ 系统通知 + 定时提醒
   ------------------------------------------------------------
   与 /api/chat 的流式不同，这条连接**长期挂着**：服务端在没人提问时
   （定时提醒到点）也能把内容推过来。
   ============================================================ */
const AUTO = {
  ctrl: null,      // AbortController：重连前先掐掉旧连接
  timer: 0,        // 重连计时器：退出 / 重连时清掉，避免页面销毁后还在连
  retry: 0,        // 连续失败次数（用于退避）
  notified: false, // 是否已问过通知权限
  notifiedKeys: new Set(),   // 同一件事只提醒一次（任务确认 / 任务完成等）
  liveNotifs: [],  // 浏览器模式下持有 Notification 引用，避免 onclick 随 GC 丢失
  notifyTargets: {},         // 通知 id -> 点击后的落点（Electron 主进程点击回调按 id 找回）
  notifySeq: 0,
  askNotifyAt: {},           // sid -> 最近一次「等你回答」通知时间：流 / 待办 / 快照三路共用
};
/** Electron 壳是否可用（主进程通知点击可靠，且能还原最小化窗口） */
function nativeNotify() {
  return (typeof window !== 'undefined' && window.gmWin && typeof window.gmWin.notify === 'function') ? window.gmWin : null;
}
function rememberNotifyTarget(target) {
  AUTO.notifySeq += 1;
  const id = 'n' + AUTO.notifySeq + '_' + Date.now().toString(36);
  AUTO.notifyTargets[id] = target || null;
  const keys = Object.keys(AUTO.notifyTargets);
  if (keys.length > 50) delete AUTO.notifyTargets[keys[0]];
  return id;
}
function notifySupported() {
  return typeof Notification !== 'undefined';
}
// 请求系统通知权限（要在用户交互里调用，浏览器才认）
async function ensureNotifyPermission() {
  if (!notifySupported()) return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  if (Notification.permission === 'denied') return 'denied';
  if (AUTO.notified) return Notification.permission;
  AUTO.notified = true;
  try {
    return await Notification.requestPermission();
  } catch (e) {
    return 'denied';
  }
}
// 设置页展示权限状态：Electron 壳里恒为 granted，浏览器模式下可能被拒绝。
function notifyPermissionLabel() {
  if (!notifySupported()) return '当前环境不支持系统通知';
  const p = Notification.permission;
  if (p === 'granted') return '系统通知：已授权';
  if (p === 'denied') return '系统通知：已被浏览器 / 系统拒绝，请在站点权限里重新允许';
  return '系统通知：尚未授权，点「发送测试通知」时申请';
}
/** 设置页「发送测试通知」：借用户手势申请权限并预热音频。 */
async function notifyTest() {
  const perm = await ensureNotifyPermission();
  warmNotifySound();
  if (perm === 'denied') {
    toast('系统通知被拒绝，请在浏览器 / 系统设置里允许', 'error');
    return;
  }
  if (!notifyCfg().banner) toast('横幅已在设置里关闭，测试只会播放提示音', 'error');
  showSystemNotify('测试通知', '如果你看到这条通知，说明系统通知正常。', 'done', null);
}
// 不同事件用不同音高区分：完成（高）/ 需要你（中）/ 需要留意（中低）/ 出错（低）/ 提醒（次高）
const NOTIFY_TONES = {
  done: 880,      // A5：完成
  ask: 660,       // E5：等你回答 / 待处理
  warn: 587,      // D5：输出被截断 / 轮数上限 / 暂停
  error: 392,     // G4：余额不足 / 连接中断 / 失败
  remind: 784,    // G5：提醒到点
};
let _notifyCtx = null;
/* 通知配置（设置 → 语音与提醒 → 通知）：横幅 / 声音 / 按事件开关 / 音量 */
function notifyCfg() {
  const c = (typeof state !== 'undefined' && state && state.config) || {};
  const vol = Number(c.notify_volume == null ? 60 : c.notify_volume);
  return {
    banner: c.notify_banner !== false, sound: c.notify_sound !== false,
    volume: Math.max(0, Math.min(100, Number.isFinite(vol) ? vol : 60)) / 100, done: c.notify_done !== false,
    ask: c.notify_ask !== false, error: c.notify_error !== false,
  };
}
/* 提示音：单音短提示（WebAudio 现场合成，不需要音频文件）。
   浏览器要求先有用户手势才让出声，所以发送 / 点按时先 warmNotifySound() 预热。 */
function playNotifySound(kind) {
  try {
    const cfg = notifyCfg();
    if (!cfg.sound || cfg.volume <= 0) return;
    if (kind === 'done' && !cfg.done) return;
    if (kind === 'ask' && !cfg.ask) return;
    if (kind === 'error' && !cfg.error) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!_notifyCtx) _notifyCtx = new AC();
    const ctx = _notifyCtx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const freq = NOTIFY_TONES[kind] || NOTIFY_TONES.done;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, t);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(0.16 * cfg.volume, t + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.24);
  } catch (e) { /* 没有音频设备不影响通知 */ }
}
// 在用户手势里预热音频上下文：后台标签页被浏览器挂起时也能正常出声
function warmNotifySound() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!_notifyCtx) _notifyCtx = new AC();
    if (_notifyCtx.state === 'suspended') _notifyCtx.resume().catch(() => {});
  } catch (e) { /* ignore */ }
}
/* ------------------------------------------------------------
   通知文案：系统通知只吃纯文本
   ------------------------------------------------------------
   Windows 通知（Electron Notification → Toast）没有 Markdown / 富文本通道，
   **加粗**、###、`代码`、[链接](url)、表格竖线、代码围栏都会原样露出来。
   所有进通知的文案先在这里压成一句话：代码块 →「[代码]」、图片 →「[图片]」、
   链接只留文字、去掉标题 / 引用 / 列表 / 表格 / 强调标记，再按句读截断。
   ------------------------------------------------------------ */
function mdToPlain(text, max) {
  let s = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  // 代码块 / 图片 / 链接：留可读占位或文字，丢掉标记与地址
  s = s.replace(/```[\s\S]*?(?:```|$)/g, ' [代码] ');
  s = s.replace(/~~~[\s\S]*?(?:~~~|$)/g, ' [代码] ');
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' [图片] ');
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, (_m, t) => (t || ' '));
  s = s.replace(/<((?:https?|mailto):[^>\s]+)>/g, ' ');
  // 只清常见 HTML 标签：`ask:<qid>` 这类代码里的尖括号不是标签，不能一起吃掉
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<\/?(?:a|b|i|em|strong|code|pre|br|p|div|span|ul|ol|li|table|thead|tbody|tr|td|th|img|h[1-6]|blockquote|hr|del|sup|sub)\b[^>]*>/gi, ' ');
  // 行首标记：标题、引用、列表、分隔线
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, '');
  s = s.replace(/^[ \t]{0,3}>[ \t]?/gm, '');
  s = s.replace(/^[ \t]{0,3}(?:[-*+]|\d{1,3}[.)])[ \t]+/gm, '');
  s = s.replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, ' ');
  // 表格：先扔掉 |---| 对齐行，再把竖线换成空格
  s = s.replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)+\|?[ \t]*$/gm, ' ');
  s = s.replace(/\|/g, ' ');
  // 强调 / 行内代码 / 删除线：成对才去，保留 snake_case 与 2*3 这类算式
  s = s.replace(/(\*\*\*|___)(?=\S)([\s\S]*?\S)\1/g, '$2');
  s = s.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2');
  s = s.replace(/(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1');
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1');
  s = s.replace(/`([^`\n]+)`/g, '$1');
  // 常见 HTML 实体与空白收口
  s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
       .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  s = s.replace(/\s+/g, ' ').trim();
  // 占位符 / 链接留下的空格别顶在中文标点前面
  s = s.replace(/\s+([，。；：！？、）】」』])/g, '$1').replace(/([（【「『])\s+/g, '$1');
  const limit = Math.max(8, Number(max) || 100);
  if (s.length <= limit) return s;
  const head = s.slice(0, limit);
  // 优先断在句读 / 逗号 / 空格，断点太靠前就硬截
  const at = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'),
    head.lastIndexOf('；'), head.lastIndexOf('，'), head.lastIndexOf('、'), head.lastIndexOf(' '));
  const keep = at >= Math.floor(limit * 0.6) ? head.slice(0, at) : head;
  return keep.replace(/[，。；、\s]+$/, '') + '…';
}
/* 通知标题统一成「对象 · 事件」：会话 / 任务 / 提醒的名字在前，事件在后。
   对象截到 14 字，保证事件词不被系统按标题宽度截掉；没有对象时只留事件。 */
function notifyTitle(subject, event) {
  const name = mdToPlain(subject, 14);
  const act = mdToPlain(event, 18);
  if (!name) return act || 'Galgame_monster';
  return act ? name + ' · ' + act : name;
}
/* 会话标题：用侧栏里显示的名字；查不到时给中性称呼，避免标题以「 · 」开头。 */
function sessionLabel(sid) {
  const rows = (typeof state !== 'undefined' && state.sessions && state.sessions.sessions) || [];
  const row = rows.find((x) => x && String(x.id || '') === String(sid || ''));
  const title = row ? String(row.title || '').trim() : '';
  return title || '未命名会话';
}
// kind：done / ask / warn / error / remind —— 决定提示音音高（缺省按完成）
// target：点击通知后跳到哪儿，{ sessionId } 开会话、{ taskId } 开任务详情；不传就只把窗口拉前台
function showSystemNotify(title, text, kind, target) {
  const cfg = notifyCfg();
  // 声音与横幅分开控制：横幅关掉时仍按事件播提示音；声音开关在 playNotifySound 里判断
  playNotifySound(kind);
  if (!cfg.banner) return;
  // 标题一行、正文两三行：系统按宽度自己截断，这里先压成纯文本并控长度
  const head = mdToPlain(title, 40) || 'Galgame_monster';
  const body = mdToPlain(text, 100);
  // Electron 壳：通知交给主进程创建。Windows 上渲染进程的 HTML5 Notification
  // 点击事件不可靠（点了没反应），主进程的 'click' 稳定，且能先还原最小化窗口。
  const gw = nativeNotify();
  if (gw) {
    try {
      gw.notify({
        id: rememberNotifyTarget(target), target: target || null, title: head, body,
      });
      return;
    } catch (e) { /* 主进程通知失败就退回浏览器通知 */ }
  }
  if (!notifySupported() || Notification.permission !== 'granted') return;
  try {
    // silent：上面的 playNotifySound 已经出过提示音了，浏览器/系统不要再补一声
    const n = new Notification(head, { body, silent: true });
    // 持有引用：某些环境下通知对象被 GC 后 onclick 会一起失效（点了没反应）
    AUTO.liveNotifs.push(n);
    if (AUTO.liveNotifs.length > 20) AUTO.liveNotifs.shift();
    n.onclose = () => {
      const i = AUTO.liveNotifs.indexOf(n);
      if (i >= 0) AUTO.liveNotifs.splice(i, 1);
    };
    n.onclick = () => {
      if (n._jumped) return;
      n._jumped = true;
      try { window.focus(); } catch (e) { /* ignore */ }
      n.close();
      notifyJump(target);
    };
  } catch (e) { /* 通知失败不影响会话消息 */ }
}
/* 点通知后的落点：任务 → 工作台任务详情；会话 → 切回 Solo 并定位到对应消息。
   跳转失败只吞掉异常，不能让用户点完通知什么反应都没有。 */
async function notifyJump(target) {
  if (!target) return;
  if (AUTO.jumping) return;              // 重复 IPC / 多监听时只跳一次
  AUTO.jumping = true;
  try {
    if (target.taskId) {
      // 工作台脚本按需加载：先确保 workOpenTask 已定义，再切模式
      if (typeof workOpenTask !== 'function' && typeof window.gmLoadGroup === 'function') {
        try { await window.gmLoadGroup('work'); } catch (e) { /* 加载失败就走后面的兜底 */ }
      }
      if (typeof setUiMode === 'function') await setUiMode('work');
      if (typeof workOpenTask === 'function') await workOpenTask(target.taskId);
      return;
    }
    if (target.sessionId) {
      if (typeof setUiMode === 'function' && state.uiMode !== 'solo') await setUiMode('solo');
      const same = target.sessionId === state.sessions.current;
      if (!same && typeof selectSession === 'function') {
        await selectSession(target.sessionId);
      } else if (same && typeof attachStreamHost === 'function') {
        // 本会话的实时行可能被切走过：先挂回末尾，再决定怎么滚
        attachStreamHost(target.sessionId);
      }
      const idx = Number(target.messageIndex);
      const chat = $('#chat');
      const now = (typeof curSession === 'function') ? curSession() : null;
      const total = (now && Array.isArray(now.messages)) ? now.messages.length : 0;
      const isLatest = !Number.isFinite(idx) || idx >= total - 1;
      // 后台刚结束时**不要整窗重建**：内存里的消息可能还没同步，重建会把正在显示的
      // 实时行冲掉（表现就是「点通知回来，AI 输出消失」）。
      // 1) 目标行已经在 DOM 里：只滚动，不重排；
      if (!isLatest && chat) {
        const row = chat.querySelector('.msg[data-idx="' + idx + '"]');
        if (row && typeof chatScrollRow === 'function' && chatScrollRow(row)) return;
      }
      // 2) 最新一条（绝大多数完成通知）：直接回到底部看流式 / 最终输出；
      if (isLatest) {
        if (typeof scrollToBottom === 'function') scrollToBottom(true);
        return;
      }
      // 3) 更早的消息且不在当前窗口：先拉一次最新状态再定位，避免用过期数据重建
      try {
        if (typeof api === 'function') {
          const r = await api('/api/session/select', { id: target.sessionId });
          if (r && r.sessions && typeof applySessionsPayload === 'function') {
            applySessionsPayload(r.sessions, { keepCurrent: false });
            if (typeof renderSessions === 'function') renderSessions();
            if (typeof renderMessages === 'function') renderMessages();
          }
        }
      } catch (e) { /* 拉取失败就继续用本地数据试一次 */ }
      if (Number.isFinite(idx) && typeof ssFocusMessage === 'function') {
        try { await ssFocusMessage(idx); return; } catch (e) { /* 定位失败回退到底部 */ }
      }
      if (typeof scrollToBottom === 'function') scrollToBottom(true);
    }
  } catch (e) { /* 跳转失败不影响通知本身 */ }
  finally { setTimeout(() => { AUTO.jumping = false; }, 300); }
}
/* Electron 主进程的通知点击回调：主进程已经把窗口还原 / 聚焦，
   这里只需要按落点切会话或打开任务。target 随 IPC 一起回来，
   页面刷新过也能跳（不依赖内存里的 id 映射）。 */
function bindNativeNotifyClicks() {
  const gw = nativeNotify();
  if (!gw || typeof gw.onNotifyClick !== 'function') return;
  if (AUTO.nativeNotifyBound) return;    // 脚本重复加载时只绑一次，避免一次点击跳多次
  AUTO.nativeNotifyBound = true;
  gw.onNotifyClick((payload) => {
    const id = payload && payload.id;
    if (id) {
      AUTO.handledNotifies = AUTO.handledNotifies || new Set();
      if (AUTO.handledNotifies.has(id)) return;
      AUTO.handledNotifies.add(id);
      if (AUTO.handledNotifies.size > 100) AUTO.handledNotifies.clear();
    }
    const target = (payload && payload.target) || (id ? AUTO.notifyTargets[id] : null);
    if (id) delete AUTO.notifyTargets[id];
    notifyJump(target);
  });
}
bindNativeNotifyClicks();
// 同一件事只弹一次：任务确认、任务完成、提问卡等事件会重复推送
function notifyOnce(key, title, text, kind, target) {
  if (!key) { showSystemNotify(title, text, kind, target); return; }
  if (AUTO.notifiedKeys.has(key)) return;
  if (AUTO.notifiedKeys.size > 200) AUTO.notifiedKeys.clear();
  AUTO.notifiedKeys.add(key);
  showSystemNotify(title, text, kind, target);
}
/* 「等你回答」统一入口：同一个提问会同时从流式事件、会话待办、断线快照
   三个入口到达，各自的 key 不同，notifyOnce 拦不住。这里按会话做 5 秒
   滑动窗口，只保留最先到的那条（流式的文案带「N 个问题」，信息量最大）。 */
const ASK_NOTIFY_WINDOW = 5000;
function notifyAskOnce(sid, title, text) {
  const key = String(sid || '');
  const now = Date.now();
  if (key && now - (AUTO.askNotifyAt[key] || 0) < ASK_NOTIFY_WINDOW) return;
  if (key) AUTO.askNotifyAt[key] = now;
  notifyOnce('ask:' + (key || 'global') + ':' + now, title, text, 'ask', key ? { sessionId: key } : null);
}
/* 轻量对账：只拉「待审批 / 待回答」快照（/api/state 会读整份会话，太重）。
   断线、休眠、切回前台时用它兜底，避免错过清理事件后一直留着假橙点。 */
async function syncPendingState() {
  try {
    const res = await fetch('/api/pending', { headers: authHeaders() });
    if (!res.ok) return;
    const data = await res.json();
    if (!data || !data.ok) return;
    state.pending = (data.pending && typeof data.pending === 'object') ? data.pending : {};
    if (typeof renderSessions === 'function') renderSessions();
  } catch (e) { /* 对账失败不影响主流程 */ }
}
function startEvents() {
  if (AUTO.ctrl) { try { AUTO.ctrl.abort(); } catch (e) { /* ignore */ } }
  if (AUTO.timer) { clearTimeout(AUTO.timer); AUTO.timer = 0; }
  AUTO.ctrl = new AbortController();
  (async () => {
    let ok = false;
    try {
      const res = await fetch('/api/events', {
        headers: authHeaders(), signal: AUTO.ctrl.signal,
      });
      if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
      ok = true;
      AUTO.retry = 0;
      await readSSE(res, handleAutoEvent);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
    // 断线重连：3s 起，最多退到 30s
    AUTO.retry = Math.min((AUTO.retry || 0) + 1, 10);
    const wait = Math.min(3000 * AUTO.retry, 30000);
    if (!ok) console.warn('[自主推送] 连接失败，' + wait + 'ms 后重试');
    AUTO.timer = setTimeout(startEvents, wait);
  })();
}
/* 提问卡 / 审批卡是否正摆在用户眼前：是就别弹系统通知。
   Solo 之外（IDE / 工作台）看不到聊天区，窗口隐藏或失焦也算看不到。 */
function pendingCardVisible(sid) {
  if (typeof state === 'undefined' || state.uiMode !== 'solo') return false;
  if (sid && sid !== state.sessions.current) return false;
  if (typeof document === 'undefined') return true;
  return !document.hidden && document.hasFocus();
}
/* 等待用户回答 / 批准：只在看不到那张卡时提醒，点通知跳回对应会话。
   at 是后端登记时间戳，拼进去重键：同一张卡重复推送只提醒一次。 */
function notifySessionPending(sid, kind, text, at) {
  if (pendingCardVisible(sid)) return;
  const title = notifyTitle(sessionLabel(sid), kind === 'approval' ? '等待你批准' : '等你回答');
  if (kind !== 'approval') {
    // 提问走统一入口：流式事件通常已经先弹过（文案带问题数），这里不再重复
    notifyAskOnce(sid, title, String(text || ''));
    return;
  }
  const key = 'pending:' + sid + ':' + kind + ':' + (at || 0);
  notifyOnce(key, title, String(text || ''), 'ask', { sessionId: sid });
}
function handleAutoEvent(obj) {
  if (!obj || !obj.type) return;
  // 沙箱目录树增量变化（服务端 fs.watch 推送）：只刷新受影响的已加载目录
  if (obj.type === 'sandbox_tree') {
    if (typeof ideOnTreeChanged === 'function') ideOnTreeChanged(obj);
    return;
  }
  // 手机配对请求：桌面立刻弹确认（与手机上的 6 位校验码核对）
  if (obj.type === 'mobile_pair') {
    if (typeof showMobilePairPrompt === 'function') showMobilePairPrompt(obj);
    return;
  }
  // 会话运行态（待审批 / 待回答）：更新侧栏圆点；看不到那张卡时再弹系统通知
  if (obj.type === 'session_pending_snapshot') {
    // SSE（重）连上时服务端先发全量快照：以它为准，清掉断线期间错过的假待办
    const prev = state.pending || {};
    state.pending = (obj.pending && typeof obj.pending === 'object') ? obj.pending : {};
    if (typeof renderSessions === 'function') renderSessions();
    // 断线期间新出现的「等你回答 / 审批」不能只亮个圆点：看不到那张卡时补一条系统通知
    Object.keys(state.pending).forEach((sid) => {
      const kind = String(state.pending[sid] || '');
      if (!kind || prev[sid] === kind || pendingCardVisible(sid)) return;
      const title = notifyTitle(sessionLabel(sid), kind === 'approval' ? '等待你批准' : '等你回答');
      if (kind !== 'approval') {
        // 提问走统一入口：流式 / 待办通知通常刚到过，这里不重复弹
        notifyAskOnce(sid, title, '有会话在等待你处理');
        return;
      }
      notifyOnce('pending-snapshot:' + sid + ':' + kind, title, '有会话在等待你处理', 'ask', { sessionId: sid });
    });
    // 重连快照里仍有待回答 / 待审批：把卡片补回当前会话的消息流
    if (state.pending[String(state.sessions.current || '')] && typeof renderPendingCards === 'function') {
      renderPendingCards();
    }
    return;
  }
  if (obj.type === 'session_pending') {
    const sid = String(obj.sid || '');
    if (sid) {
      state.pending = state.pending || {};
      const kind = String(obj.kind || '');
      if (kind) state.pending[sid] = kind;
      else delete state.pending[sid];
      if (typeof renderSessions === 'function') renderSessions();
      if (kind) notifySessionPending(sid, kind, obj.text, obj.at);
      // 当前会话的 ask / approval 事件：即使主聊天流断过，也补建卡片
      if (kind && sid === String(state.sessions.current || '') && typeof renderPendingCards === 'function') {
        renderPendingCards();
      }
    }
    return;
  }
  if (obj.type === 'tldr') {
    if (typeof applyTldrUpdate === 'function') applyTldrUpdate(obj.sid, obj.index, obj.tldr);
    return;
  }
  if (obj.type === 'session_title') {
    // 后台生成标题完成后推送：只改这一行的标题，避免整份 /api/state 重拉
    const sid = String(obj.sid || '');
    const title = String(obj.title || '');
    if (sid && title) {
      const rows = (state.sessions && state.sessions.sessions) || [];
      const row = rows.find((x) => x && x.id === sid);
      if (row) row.title = title;
      if (typeof renderSessions === 'function') renderSessions();
    }
    return;
  }
  if (obj.type === 'notify') {
    showSystemNotify(obj.title ? notifyTitle(obj.title, '提醒') : '提醒', obj.text || '', 'remind',
                     { sessionId: obj.session_id });
    if (obj.session_id === state.sessions.current) {
      appendAutoMessage(obj.text || '', obj.title || '提醒');
    } else {
      toast(mdToPlain(obj.text || '有一条提醒', 80), 'success');
    }
    return;
  }
  // 资源管理器右键菜单：把该目录落成会话并切到 IDE
  if (obj.type === 'open_path') {
    openPathInApp(obj.path || '');
    return;
  }
  // 后台预压缩完成：事件里已带最新占用，直接刷新当前会话的进度条
  if (obj.type === 'context_update') {
    const cur = (state.sessions || {}).current;
    // 压缩结束：按事件里的 sid 清掉「正在压缩」标记（别的会话也不能留着）
    if (typeof compressPendingClear === 'function') compressPendingClear(obj.session_id || cur);
    if (!obj.session_id || obj.session_id === cur) {
      if (obj.context && typeof renderContextBar === 'function') {
        renderContextBar(obj.context);   // 内部会同步压缩分隔线
      }
    }
    return;
  }
  // 后台预压缩开始：只提示，不阻塞发送
  if (obj.type === 'context_compressing') {
    const cur = (state.sessions || {}).current;
    if (typeof compressPending === 'function') compressPending(obj.session_id || cur);
    return;
  }
  // 日程 / 产物变更：工作台里直接刷新（事件驱动，30 秒轮询只是兜底）
  if (obj.type === 'calendar_update' || obj.type === 'artifact_update') {
    if (typeof window.gmTodayRefresh === 'function') window.gmTodayRefresh(300);
    if (state.uiMode === 'work' && typeof workLoad === 'function') workLoad(false);
    return;
  }
  // 任务引擎的进度事件：交给工作台刷新。其它模式下不打扰用户，
  // 只在本轮「刚结束」时弹一条系统通知。
  if (obj.type === 'task_update') {
    if (typeof workOnTaskEvent === 'function') workOnTaskEvent(obj.task);
    if (typeof window.gmTodayRefresh === 'function') window.gmTodayRefresh(300);
    const t = obj.task || {};
    const steps = t.steps || [];
    // 用户看不到工作台时，才用系统通知催一下；正在工作台里就不打扰
    const away = document.hidden || !document.hasFocus();
    const nudge = away || state.uiMode !== 'work';
    const blocked = steps.find((s) => s.status === 'blocked');
    if (blocked && nudge) {
      notifyOnce('task-blocked:' + t.id + ':' + blocked.id, notifyTitle(t.title || '任务', '等待确认'),
        blocked.title || '下一步', 'ask', { taskId: t.id });
    }
    const manual = (t.status === 'paused')
      ? steps.find((s) => s.status === 'pending' && !s.tool) : null;
    if (manual && nudge) {
      notifyOnce('task-manual:' + t.id + ':' + manual.id, notifyTitle(t.title || '任务', '等待你完成'),
        manual.title || '下一步', 'ask', { taskId: t.id });
    }
    if (nudge && (t.status === 'done' || t.status === 'failed')) {
      // 正文别重复任务名（标题里已经有了）：给进度或失败原因
      const p = t.progress || {};
      const total = Number(p.total || steps.length || 0);
      const doneN = Number(p.done || 0);
      const detail = t.status === 'failed'
        ? String(t.error || '任务执行失败')
        : (total ? ('已完成 ' + doneN + '/' + total + ' 步') : '任务已完成');
      notifyOnce('task-' + t.status + ':' + t.id + ':' + (t.updated_at || t.finished_at || ''),
        notifyTitle(t.title || '任务', t.status === 'done' ? '任务完成' : '任务失败'),
        detail, t.status === 'done' ? 'done' : 'error', { taskId: t.id });
    }
  }
}
// 右键菜单 / 冷启动：把目录落成会话（同目录复用最近的一条），并切到 IDE
async function openPathInApp(path) {
  if (!path) return;
  try {
    const r = await api('/api/open/path', { path });
    if (!r || !r.ok) throw new Error((r && (r.error || r.message)) || '打开失败');
    if (typeof applySessions === 'function') applySessions(r, { keepCurrent: false });
    if (typeof renderMessages === 'function') renderMessages();
    if (typeof resetIdeForSession === 'function') resetIdeForSession();
    if (typeof setUiMode === 'function') await setUiMode('ide');
    if (typeof loadIdeTree === 'function') loadIdeTree();
    toast((r.created ? '已新建会话并打开：' : '已打开已有会话：') + path, 'success');
  } catch (e) {
    toastErr('打开目录', e);
  }
}
// 把一条「不是用户触发」的消息插进当前视图（solo 加气泡）
function appendAutoMessage(text, tag) {
  if (!text) return;
  // 同步进前端会话数据，避免「DOM 有、内存没有」导致后续按 index 的操作错位
  const s = (typeof curSession === 'function') ? curSession() : null;
  if (s && Array.isArray(s.messages)) {
    s.messages.push({ role: 'assistant', content: text, auto: true });
  }
  try {
    appendAi(safeRenderMarkdown(text), text, undefined, undefined, undefined, undefined, undefined, { keepScroll: true });
  } catch (e) {
    appendAi(text, text, undefined, undefined, undefined, undefined, undefined, { keepScroll: true });
  }
}
/* ---------------- 提醒任务面板 ---------------- */
function fmtTaskTime(ts) {
  const d = new Date((ts || 0) * 1000);
  if (!ts) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
async function loadTasks() {
  const box = $('#remind-list');
  if (!box) return;
  try {
    const r = await api('/api/tasks', { op: 'list' });
    const items = (r && r.tasks) || [];
    const sysOk = !!(r && r.system_notify);
    const hint = $('#remind-syshint');
    if (hint) hint.textContent = sysOk
      ? '系统通知：可用（即使本程序没开也会弹）'
      : '系统通知：不可用，将只在程序运行时提醒';
    const rt = items.filter((t) => t.kind === 'reminder');
    box.innerHTML = '';
    if (!rt.length) box.innerHTML = '<div class="remind-empty">还没有提醒任务</div>';
    rt.forEach((t) => {
      const row = document.createElement('div');
      row.className = 'remind-row' + (t.enabled ? '' : ' off');
      row.innerHTML = '<span class="remind-when">' + fmtTaskTime(t.at) + '</span><span class="remind-text"></span>'
        + (t.repeat ? '<span class="remind-rep">' + t.repeat + '</span>' : '')
        + '<button class="remind-del" title="删除">✕</button>';
      row.querySelector('.remind-text').textContent = t.text || '（提醒）';
      row.querySelector('.remind-del').onclick = async () => {
        if (!confirm('删除提醒「' + (t.text || '') + '」？')) return;
        try {
          await api('/api/tasks', { op: 'delete', id: t.id });
          loadTasks();
        } catch (e) { toastErr('删除提醒', e); }
      };
      box.appendChild(row);
    });
  } catch (e) {
    toastErr('读取提醒任务', e);
  }
}
/* ---------------- 提醒开关（总开关 + 细分） ----------------
   总开关关闭时，细分项全部禁用；值写 config，后端会同步注销 / 恢复 Windows 计划任务。 */
const REMINDER_SWITCHES = [['reminders-enabled', 'reminders_enabled'], ['reminder-inapp-enabled', 'reminder_inapp_enabled'],
  ['reminder-system-enabled', 'reminder_system_enabled'], ['reminder-calendar-enabled', 'reminder_calendar_enabled'], ];
const REMINDER_SUB_IDS = ['#reminder-inapp-enabled', '#reminder-system-enabled', '#reminder-calendar-enabled'];
function syncReminderSwitches() {
  // 设置弹窗里的「恢复本页默认」只改工作副本：优先读 draftCfg，弹窗未打开时再读已保存配置
  const cfg = (typeof draftCfg !== 'undefined' && draftCfg) ? draftCfg : (state.config || {});
  REMINDER_SWITCHES.forEach(([id, key]) => {
    const el = $('#' + id);
    if (el) el.checked = cfg[key] !== false;
  });
  const master = cfg.reminders_enabled !== false;
  REMINDER_SUB_IDS.forEach((sel) => {
    const el = $(sel);
    if (el) el.disabled = !master;
  });
}
function bindReminderSwitches() {
  REMINDER_SWITCHES.forEach(([id, key]) => {
    const el = $('#' + id);
    if (!el) return;
    el.onchange = async () => {
      const patch = {};
      // 这项是即时保存：同步内存配置、设置工作副本与快照，避免随后点「保存」把旧值写回去 / 误标为未保存
      const applyLocal = (on) => {
        patch[key] = !!on;
        state.config = Object.assign({}, state.config || {}, patch);
        if (typeof draftCfg !== 'undefined' && draftCfg) {
          draftCfg = Object.assign({}, draftCfg, patch);
        }
        if (typeof settingsSnapshot !== 'undefined' && settingsSnapshot) {
          try {
            const snap = JSON.parse(settingsSnapshot);
            snap.config = Object.assign({}, snap.config || {}, patch);
            settingsSnapshot = JSON.stringify(snap);
          } catch (e) { /* 忽略 */ }
        }
      };
      applyLocal(el.checked);
      syncReminderSwitches();
      try {
        await api('/api/config', patch);
        toast(el.checked ? '已开启' : '已关闭', 'ok');
      } catch (e) {
        el.checked = !el.checked;
        applyLocal(el.checked);
        syncReminderSwitches();
        toastErr('保存提醒开关', e);
      }
    };
  });
  syncReminderSwitches();
}
async function addReminder() {
  const atEl = $('#remind-at');
  const textEl = $('#remind-text');
  const repEl = $('#remind-repeat');
  const at = atEl ? atEl.value : '';
  const text = textEl ? textEl.value.trim() : '';
  if (!at) { toast('请先选时间', 'error'); return; }
  if (!text) { toast('请填提醒内容', 'error'); return; }
  try {
    const rep = repEl ? repEl.value : '';
    // 走 add_reminder：注册 Windows 计划任务（程序关着也能弹），同时并入工作台日程。
    const r = await api('/api/tasks', {
      op: 'add_reminder', at: at.replace('T', ' '), text, repeat: rep, session_id: state.sessions.current,
    });
    if (!r || !r.ok) { toast('添加失败：' + ((r && r.error) || ''), 'error'); return; }
    if (textEl) textEl.value = '';
    toast('已加入工作台「日程」', 'success');
    loadTasks();
  } catch (e) {
    toastErr('添加提醒', e);
  }
}
