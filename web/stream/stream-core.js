'use strict';
/* 流式对话 · stream-core.js
   主流程 streamChat：请求 / 事件 / 渲染 / 收尾
   原 web/stream.js 拆分而来：按 index.html 中的顺序加载，共享全局作用域。 */
// 实时过程组的 aria-controls id 计数器（多会话并行时也要唯一）
let _liveFoldSeq = 0;
/* attach：接管仍在后台运行的任务，把数据源从 /api/chat 换成 /api/chat/attach。
   事件、渲染、收尾全部走下面同一套管线，因此体验与正常发送完全一致
   （思考块 / 工具卡 / 提问卡都实时重建）。 */
async function streamChat(extra, resume, attach, opts) {
  // 本条流归属的会话：之后所有 DOM / 滚动 / 停止都按它判断，
  // 用户切到别的会话不影响这一条继续跑。
  // opts.sid：调用方在 await 之前定下的目标会话；不给就取当前会话。
  const sid = String((opts && opts.sid) || state.sessions.current || '');
  const isCur = () => String(state.sessions.current || '') === sid;
  // 本轮的请求级 id：停止请求只在同一轮内生效，避免空闲 / 迟到的 stop 吞掉下一条消息。
  const turnId = attach ? '' : ('t_' + Date.now().toString(36) + '_'
    + Math.random().toString(36).slice(2, 8));
  // 局部遮蔽全局 scrollToBottom：后台会话收流时绝不拽动用户正在看的窗口
  const scrollToBottom = (force) => { if (isCur()) window.scrollToBottom(force); };
  // attach 接管：live 数据是唯一来源，旧数据（若有）先清掉再回放。
  // 历史里的「进度快照行」由 renderMessages 按 live 数据投影替换，不再单独删 DOM。
  if (attach) {
    const oldLive = liveOf(sid, true);
    if (oldLive && oldLive.blocks.length) liveDrop(sid);
  }
  const live = liveOf(sid);
  // live 投影用的工具 FIFO：与 DOM 的 row._toolQueue 同规则，避免同名并行工具错配
  const liveToolQ = {};
  // 头像情绪：只对当前会话生效，后台会话不驱动可见头像。
  const setAva = (state, opts) => {
    if (isCur() && typeof window.gmAvatarState === 'function') window.gmAvatarState(state, opts);
  };
  let reasoningRetry = false;
  // AI 占位：先摆一组「呼吸点」表示正在生成，首个 token 到达即换成正文
  // resume：续写模式——复用上一条被打断的气泡，把已有文本当流式起点
  let row;
  let base = '';
  // attach 接管时若已有半截实时行，先把它当占位正文显示，首个重放事件到达后再重绘
  const attachSeed = (attach && typeof attach.seedText === 'string') ? String(attach.seedText || '') : '';
  if (resume && resume.row) {
    row = resume.row;
    base = resume.base || '';
    // 续写：把旧的「多段正文 / 提问卡」并回**一段仍然挂在文档里的**正文节点，
    // 否则收尾重排会留下重复内容。
    // 这里以前写的是「删掉第 2 段起的全部，再把 row._content 当保留段」——
    // 但收尾重排后 `_content` 指向的是**最后一段**（buildBlocksView 的 parts 末尾），
    // 多段正文时被删掉的正是它自己：整轮续写的 token 全写进一个脱离文档的节点，
    // 界面一直不变化，只有切会话 / 刷新重建才看得到（现场 00:30 的「继续输出」）。
    let keep = row._content;
    const secs = (row._secs || []).filter((n) => n && n.parentNode);
    if (secs.length && secs.indexOf(keep) < 0) keep = secs[secs.length - 1];
    (row._secs || []).forEach((n) => { if (n !== keep) n.remove(); });
    (row._asks || []).forEach((n) => n.remove());
    // 续写：上一轮的过程折叠由本轮重新生成，先撤掉旧折叠（否则收尾重排后会与新折叠同屏重复）；
    // 旧折叠里的计划卡先救出来，别跟着折叠一起删掉。
    const oldPlan = (row._planCard && row._planCard.isConnected)
      ? row._planCard : row._wrap.querySelector('.plan-card');
    if (oldPlan && oldPlan.parentNode) oldPlan.remove();
    row._wrap.querySelectorAll(':scope > .process-fold').forEach((n) => n.remove());
    if (oldPlan) row._wrap.insertBefore(oldPlan, row._wrap.firstChild);
    row._flows = [];
    row._flowWrap = null;
    row._flow = null;
    row._flowHead = null;
    row._flowLabel = null;
    row._flowMeta = null;
    row._flowTime = null;
    row._flowCaret = null;
    if (!keep || !keep.parentNode) {
      // 极端情况（行被别处重排过）：新建一段正文再接流，别把输出写进死节点
      keep = document.createElement('div');
      keep.className = 'content';
      const anchor = row._wrap.querySelector(':scope > .run-footer, :scope > .msg-actions, :scope > .live-bar, :scope > .end-note');
      row._wrap.insertBefore(keep, anchor || null);
    }
    row._secs = [keep];
    row._asks = [];
    row._content = keep;
    keep.style.display = '';
    keep.textContent = base;                      // 清掉旧的 markdown 渲染，改为纯文本起点
    row._raw = base;
    const oldBar = row._wrap.querySelector('.msg-actions');
    if (oldBar) oldBar.remove();                  // 移除旧操作条，流结束后统一重建
    row._usageEl = row._usageEl || row._wrap.querySelector('.usage-line') || null;
    // 续写 / 断点继续期间先收起上一轮的收尾区，结束时再按新结果重建
    row._wrap.classList.add('rf-streaming');
    row._endReason = null;
    row._finishData = null;
    row._rfBOpen = false;
    row._rfUsageOpen = false;
  } else {
    row = appendAi('', '', undefined);
    // 先标实时行，再继承计划：applyRunEnvelope 用 dataset.live 判断「流式中」，
    // 先继承会给旧计划建一张 plan-only 折叠（显示成 4/4 步「已完成」），
    // 真实过程折叠出现后两张卡同屏重复。
    if (row) row.dataset.live = '1';
    // 接管后台续写：新行先把上一轮的计划继承过来，进度不必等模型下次 update_plan
    if (attach && row && typeof planSeedFromSession === 'function') planSeedFromSession(row);
  }
  // 标记「这是尚未落库的实时行」：断流后回放接管时靠它撤掉旧行，
  // 否则同一轮会出现「半截实时行 + 从头回放的新行」两份。
  // 续写复用旧行时 _streamDone 还是上一轮的 true，也在这里复位。
  if (row) { row.dataset.live = '1'; row._streamDone = false; }
  // 流式期间不展示上一轮 / 未完成的收尾区，结束后由 stream 收尾重建
  if (row && row._wrap) row._wrap.classList.add('rf-streaming');
  // 本轮验收报告：实时作为时间线节点挂进 flow，收尾重排后据此重新挂回。
  if (row) row._acceptanceReports = [];
  // 把这一轮**整条消息**装进 host：切走时 #chat 会被重建，host 只是离开文档，节点与事件都还在。
  // 必须包住 row 本身而不是 row._wrap —— 否则切回来时 attachStreamHost 会把 host 移到 #chat 下，
  // .content-wrap 脱离 .msg，max-width / 居中 / 内边距全部失效（表现为内容贴满两侧）。
  const host = document.createElement('div');
  host.className = 'stream-host';
  if (row.parentNode) {
    row.parentNode.insertBefore(host, row);
    host.appendChild(row);
  }
  registerStream(sid, host, row, turnId);
  if (window.__chatReach && typeof window.__chatReach.begin === 'function') {
    try { window.__chatReach.begin(sid, row); } catch (e) { /* 指标失败不影响流式 */ }
  }
  // attach：历史里可能已经有一条进度快照行；立即按实时行重排一次，让这条由 live 行接管，
  // 避免「快照行 + 实时行」两份同时出现。
  if (attach && isCur() && typeof renderMessages === 'function') renderMessages(undefined, true);
  // 只有当前会话的实时行接管活跃头像；后台会话不抢可见头像。
  if (isCur()) {
    const liveAv = row.querySelector('.avatar');
    if (liveAv && typeof window.gmAvatarSetActive === 'function') window.gmAvatarSetActive(liveAv);
  }
  setAva('thinking');                 // 先把姿态放到“一起想”，首个 delta 再转书写
  const stRef = state.streams[sid];
  let c = row._content;
  // 流式期间 c 会被换成新建的正文段；过程阶段只收口当前正文段，不把已显示的文字搬进折叠
  const firstContent = c;
  if (attachSeed && c) {
    c.textContent = attachSeed;
    row._raw = attachSeed;
  }
  // 正文分段：提问卡插在两次正文之间，后续输出另起一段，不再堆到消息末尾
  row._secs = [c];
  row._asks = [];
  c.style.whiteSpace = 'pre-wrap';
  // 实时状态条：左侧扫描光环图标 + 当前动作 + 已用秒数。
  // 目的：模型思考 / 跑工具时界面不能只有闪烁光标，否则用户分不清「在跑」和「卡死」。
  const typing = document.createElement('span');
  typing.className = 'live-bar';
  // 图标：静止细环 + 旋转扫描弧 + 呼吸核心点（纯 CSS，不逐点设延迟）
  typing.innerHTML = '<span class="live-orb" aria-hidden="true"><i class="live-orb-ring"></i><i class="live-orb-core"></i></span><span class="live-text" aria-hidden="true">正在发送…</span>'
                   + '<span class="live-sec" aria-hidden="true"></span>';
  // 放在 content 外层：正文每次重绘都会清空 c.textContent，放里面会被冲掉
  row._wrap.appendChild(typing);
  // 回答区占位：过程进行中、首个正文 token 还没到时，明确告诉用户答案会出现在这里。
  const answerPlaceholder = document.createElement('div');
  answerPlaceholder.className = 'answer-placeholder';
  answerPlaceholder.setAttribute('aria-hidden', 'true');
  answerPlaceholder.innerHTML = '<span class="ap-orb" aria-hidden="true"></span><span class="ap-text">正在处理… · 回答将显示在这里</span>';
  if (typing.parentNode === row._wrap) row._wrap.insertBefore(answerPlaceholder, typing);
  const placeholderText = answerPlaceholder.querySelector('.ap-text');
  let answerPlaceholderGone = false;
  const clearAnswerPlaceholder = () => {
    if (answerPlaceholderGone) return;
    answerPlaceholderGone = true;
    answerPlaceholder.remove();
  };
  if (attachSeed) {
    clearAnswerPlaceholder();
    const seedTextEl = typing.querySelector('.live-text');
    if (seedTextEl) seedTextEl.textContent = '正在恢复连接…';
  }
  // 发送后先强制贴底一次：长会话里 live 行 / 状态条若落在 composer 遮罩下，
  // 在首个 SSE 事件到来前会看起来像「发完消息什么都没有」。
  scrollToBottom(true);
  // 状态条常驻在正文下方，直到本轮结束。
  // 每个 delta 都 appendChild 会把节点「移除再插入」，CSS 动画随之重头播一遍（图标会抖），
  // 所以只有它不在末尾时才挪。
  const keepLiveLast = () => {
    if (row._wrap && row._wrap.lastElementChild !== typing) row._wrap.appendChild(typing);
  };
  // 上行链路中断：只提示 + 给一个「停止本轮」，重试策略不变，由用户自己决定等还是停。
  let retryNote = null;
  const clearRetryNote = () => {
    if (retryNote && retryNote.parentNode) retryNote.remove();
    retryNote = null;
  };
  const showRetryNote = (obj) => {
    const st = String((obj && obj.state) || '');
    if (st !== 'upload' && st !== 'network') { clearRetryNote(); return; }
    if (!retryNote || !retryNote.isConnected) {
      retryNote = document.createElement('div');
      retryNote.className = 'retry-note';
      retryNote.innerHTML = '<span class="rn-ico">⚠</span><span class="rn-text" role="status" aria-live="polite"></span><button type="button" class="rn-stop">停止本轮</button>';
      retryNote.querySelector('.rn-stop').onclick = () => {
        if (typeof stopStreaming === 'function') stopStreaming();
      };
      if (row._wrap) row._wrap.insertBefore(retryNote, typing);
    }
    const n = Math.max(1, Number(obj && obj.n) || 1);
    const why = st === 'network' ? '网络不通' : '请求发送中断';
    retryNote.querySelector('.rn-text').textContent = why + '，已重试 ' + n + ' 次 · 可能是网络或代理不稳定；可以继续等待，或点右侧停止本轮。';
  };
  // 客户端连接中断、自动恢复接管期间的状态条：不把 TypeError 写进正文
  let reconnectNote = null;
  const showReconnectNote = () => {
    if (retryNote && retryNote.isConnected) return;
    if (reconnectNote && reconnectNote.isConnected) return;
    reconnectNote = document.createElement('div');
    reconnectNote.className = 'retry-note reconnect-note';
    reconnectNote.innerHTML = '<span class="rn-ico">⚠</span><span class="rn-text" role="status" aria-live="polite">连接中断，正在自动恢复…</span>';
    if (row._wrap) {
      const anchor = (typing && typing.parentNode === row._wrap) ? typing : null;
      row._wrap.insertBefore(reconnectNote, anchor);
    }
  };
  // 子代理卡片：按 group 分卡（探索小队 / 子代理小队 / 自动复核 / 工作流子代理…），
  // 同一组内每个代理一行；和审批卡一样放进过程折叠，按事件顺序对应到具体步骤。
  const subagentBoxes = Object.create(null);   // group -> card
  let subagentTimer = 0;
  const subagentRows = {};        // id -> {el, group, done, fail, t0}
  const SUB_ROLE = { searcher: '侦察', reader: '阅读', finder: '定位', worker: '执行',
    critic: '反证者', researcher: '资料调研员', reviewer: '代码审查员',
    'fidelity-reviewer': '还原复核员', implementer: '实现者', planner: '规划师' };
  const SUB_GROUP = (g) => String(g || '探索小队');
  // 运行中的行每 0.4 秒刷一次耗时：子代理常常几十秒没有任何事件，
  // 没有秒数用户分不清「在跑」和「卡死」。卡片被重绘掉就自动停表。
  const subAgentTick = () => {
    const ids = Object.keys(subagentRows);
    let alive = false;
    ids.forEach((id) => {
      const s = subagentRows[id];
      if (!s.el || !s.el.isConnected) return;
      if (!s.done) {
        alive = true;
        const t = s.el.querySelector('.subagent-time');
        if (t) t.textContent = ((Date.now() - s.t0) / 1000).toFixed(1) + 's';
      }
    });
    if (!alive && subagentTimer) { clearInterval(subagentTimer); subagentTimer = 0; }
  };
  const subagentSummary = (group) => {
    const box = subagentBoxes[SUB_GROUP(group)];
    if (!box) return;
    const ids = Object.keys(subagentRows).filter((id) => subagentRows[id].group === SUB_GROUP(group));
    const done = ids.filter((id) => subagentRows[id].done).length;
    const fail = ids.filter((id) => subagentRows[id].fail).length;
    const sum = box.querySelector('.subagent-sum');
    if (sum) sum.textContent = '完成 ' + done + '/' + ids.length + (fail ? ' · 失败 ' + fail : '');
  };
  const ensureSubagentBox = (group) => {
    const key = SUB_GROUP(group);
    const old = subagentBoxes[key];
    if (old && old.isConnected) return old;
    if (!isCur()) return null;
    const box = document.createElement('div');
    box.className = 'subagent-card card-base';
    box.dataset.group = key;
    box.innerHTML = '<div class="subagent-head"><button type="button" class="subagent-fold" title="收起 / 展开"><span class="subagent-caret">▾</span></button>'
      + '<span class="subagent-title">' + escapeHtml(key) + '</span><span class="subagent-sum">启动中…</span></div><div class="subagent-body"></div>';
    const fold = box.querySelector('.subagent-fold');
    fold.onclick = () => {
      const folded = box.classList.toggle('folded');
      fold.querySelector('.subagent-caret').textContent = folded ? '▸' : '▾';
    };
    // 先收口当前正文段，保证「正文 → 子代理卡」的顺序，
    // 再和审批卡 / 工具卡一起放进过程折叠。
    beginProcessPhase('subagent');
    ensureFlow().appendChild(box);
    followProcessStep(box);
    if (typeof updateFlowMeta === 'function') updateFlowMeta(row);
    subagentBoxes[key] = box;
    if (!subagentTimer) subagentTimer = setInterval(subAgentTick, 400);
    return box;
  };
  const subagentRow = (id, group) => {
    const key = SUB_GROUP(group);
    const box = ensureSubagentBox(key);
    if (!box) return null;
    const rk = key + '|' + id;
    if (!subagentRows[rk]) {
      const r = document.createElement('div');
      r.className = 'subagent-row running';
      r.innerHTML = '<div class="subagent-top"><span class="subagent-dot"></span><span class="subagent-role"></span><div class="subagent-main"><div class="subagent-ask"></div><div class="subagent-step">排队中…</div></div>'
        + '<span class="subagent-time"></span><span class="subagent-ico">⋯</span></div><div class="subagent-detail"><div class="subagent-metrics"></div><div class="subagent-result"></div></div>';
      // 点一行展开：看完整问题、指标与结论预览（默认收起，不抢正文）
      r.querySelector('.subagent-top').onclick = () => {
        const d = r.querySelector('.subagent-detail');
        const next = !foldIsOpen(r, 'open', true);
        foldTransition(r, d, next, { cls: 'open', positive: true, ms: 180 });
      };
      box.querySelector('.subagent-body').appendChild(r);
      subagentRows[rk] = { el: r, group: key, id: id, done: false, fail: false, t0: Date.now() };
    }
    return subagentRows[rk];
  };
  const subagentOf = (obj) => subagentRows[SUB_GROUP(obj.group) + '|' + obj.id];
  // 注意：不能叫 liveText —— 会遮蔽全局的 liveText(L, t)，回放 delta 时
  // 调用的就变成这个 DOM 元素，抛 TypeError 把整条流打断。
  const liveTip = typing.querySelector('.live-text');
  const liveSec = typing.querySelector('.live-sec');
  // 折叠头标题只放稳定信息（动作），易变细节（字数 / 字节数 / 文件名）只进状态条。
  // 以前两者都塞进折叠头，输出阶段每帧带一次新字数，折叠头标题不停抖动。
  const FLOW_LABEL_MAX = 36;        // 与 chat.js processFoldTitle 的 clipText(36) 同口径
  const flowActionText = (t) => {
    const s = String(t || '').replace(/\s+/g, ' ').trim();
    return s.length > FLOW_LABEL_MAX ? s.slice(0, FLOW_LABEL_MAX - 1) + '…' : s;
  };
  // 读屏播报：只报阶段（正在输出 / 等待确认 / 完成），不报每个 delta 的字数。
  // 状态条本身是视觉信息（aria-hidden）；这里用隐藏的单一 live region 节流播报。
  let srLast = '';
  let srTimer = 0;
  let srPending = '';
  const srAnnounce = (text, force) => {
    if (!isCur()) return;                 // 后台会话不打断当前读屏
    const t = String(text || '').trim();
    if (!t || (!force && t === srLast)) return;
    srPending = t;
    if (srTimer) return;
    srTimer = setTimeout(() => {
      srTimer = 0;
      const el = document.getElementById('sr-status');
      if (el && srPending !== srLast) {
        el.textContent = srPending;
        srLast = srPending;
      }
    }, 800);
  };
  // setLive(稳定主体, 易变细节)：细节拼进状态条，但不进折叠头。
  const setLive = (t, detail) => {
    const main = String(t == null ? '' : t);
    const extra = detail == null ? '' : String(detail);
    const tip = extra ? main + ' · ' + extra : main;
    if (liveTip && liveTip.textContent !== tip) liveTip.textContent = tip;
    srAnnounce(main);
    // 折叠头同步当前动作：收起时也能一眼看到在干什么；收尾时 styleFlow 会覆盖成摘要。
    // 已有计划 / 任务标题（_runTitle）时保持稳定，不让「第 N 步」把标题覆盖掉
    // （步骤信息仍在状态条里显示），否则标题与右侧「N 步」口径打架。
    if (flowLabel && flowWrap && main && flowWrap.classList.contains('running') && !flowWrap._runTitle) {
      const s = flowActionText(main);
      if (s && flowLabel.textContent !== s) flowLabel.textContent = s;
    }
    // 已有任务标题时，当前动作放在折叠头的摘要行，收起态也能看到正在做什么。
    if (flowHead && flowWrap && main && flowWrap.classList.contains('running') && flowWrap._runTitle) {
      const sumEl = flowHead._liveSumEl || (flowHead._liveSumEl = flowHead.querySelector('.process-fold-summary'));
      if (sumEl && sumEl.textContent !== main) sumEl.textContent = main;
    }
    if (!answerPlaceholderGone && placeholderText && main) {
      const pt = main + ' · 回答将显示在这里';
      if (placeholderText.textContent !== pt) placeholderText.textContent = pt;
    }
  };
  // 秒数 / 计数的统一句式：一律字符串带单位后缀，空值清空，同值不重写
  const setLiveSec = (s) => {
    if (!liveSec) return;
    const t = (s == null || s === '') ? '' : String(s);
    if (liveSec.textContent !== t) liveSec.textContent = t;
  };
  // 状态条色调：等待用户选择 / 已作答等模型继续，用强调色胶囊与普通运行态区分
  const setLiveTone = (tone) => {
    if (!typing || !typing.dataset) return;
    const next = String(tone || '');
    if (typing.dataset.tone !== next) typing.dataset.tone = next;
  };
  const askModelCopy = () => (askReason === 'dismiss'
    ? '已交给模型自行决定，模型正在继续…'
    : (askReason === 'expired' ? '回答已超时，模型正在继续…' : '已收到回答，模型正在继续…'));
  const setAskState = (next, reason) => {
    askState = next || '';
    askReason = reason || '';
    askSlowLogged = false;
    if (askState === 'model') askAnsweredAt = Date.now();
    setLiveTone(askState === 'waiting' ? 'wait-user' : (askState === 'model' ? 'wait-model' : ''));
  };
  const clearAskState = () => {
    if (!askState) return;
    askState = ''; askReason = ''; askSlowLogged = false;
    setLiveTone('');
  };
  const cur = document.createElement('span');
  cur.className = 'cursor';
  // 输出期间给正文挂一个 streaming 标记：光标呼吸 / 新块淡入都只在这段时间生效
  if (c && c.classList) c.classList.add('streaming');
  let acc = base;
  // 当前正文段在 acc 里的起点：过程阶段开始时推进，用于回滚 / 重绘时只处理当前段。
  let segStart = base.length;
  let serverFinalText = null;   // 服务端收尾校正后的正文（摘掉裸工具 JSON / 伪标签）
  let textNode = null;          // 流式期间只往这个节点追加，避免每个 chunk 重写整段
  // —— 流式实时 Markdown（NOTE 43.96）：定稿区 + 尾巴区 ——
  // 定稿区只追加已完整的块，永不重建（富媒体 / 代码高亮不会重跑）；
  // 尾巴区是当前没写完的一段，节流重渲染。
  const liveEnabled = true;
  const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  let liveBox = null;           // .md-live：已定稿的块
  let tailBox = null;           // .md-tail：当前未完成的一段
  let liveRendered = 0;         // acc 中已推进定稿区的长度（永远落在行首）
  // 逐帧「追赶」：acc 是「已收到」，revealPos 是「已上屏」。
  // 网络一次可能给几百字，直接贴屏就是一块一块往外蹦；这里按 ~2-4 字/帧 稳定写入，
  // 积压多了自动加速（上限 48 字/帧），保证观感连续又绝不落后于网络。
  let revealPos = base.length;
  let revealRaf = 0;
  let paintTimer = 0;
  let lastPaintAt = 0;
  // 重绘节流：短板 32ms（≈30fps，与原生流式输出同档），短尾/长尾/后台自动降频。
  // 以前固定 90ms，肉眼能看出「一段一段往外蹦」。
  const PAINT_MS = 32;
  const PAINT_MS_LONG = 56;         // 尾巴偏长：解析成本上来了，降一档
  const PAINT_MS_FENCE = 90;        // 代码围栏未闭合：每帧重解析代价最高，再降一档
  const PAINT_MS_HIDDEN = 200;      // 标签页不可见：让出主线程，回来后立即补一帧
  const TAIL_RENDER_MAX = 1500;     // 尾巴超过这个长度就不再逐帧解析 Markdown（长段落掉帧主因）
  let tailFence = false;            // 尾巴是否落在未闭合的代码围栏里（决定重绘频率）
  // 尾巴纯文本判定：没有换行、没有 Markdown 标记、也不是列表项开头。
  const TAIL_PLAIN_RE = /^[^\n`*_~[\]<>#|!\\]*$/;
  const tailIsPlain = (t) => !!t && TAIL_PLAIN_RE.test(t) && !/^\s*(?:[-+]|\d+[.)])\s/.test(t);
  let thinkBox = null;
  // 思考正文按 16ms 批量追加文本节点：每个 chunk 重写整段 textContent，
  // 在 20k–32k 字的思考里会反复触发整块重排（长思考卡顿的主因之一）。
  let thinkPending = '';
  let thinkFlushTimer = 0;
  const flushThink = () => {
    if (thinkFlushTimer) { clearTimeout(thinkFlushTimer); thinkFlushTimer = 0; }
    if (!thinkPending) return;
    const chunk = thinkPending;
    thinkPending = '';
    if (thinkBox && thinkBox._body) thinkBox._body.appendChild(document.createTextNode(chunk));
  };
  const appendThink = (text) => {
    if (!thinkBox) return;
    thinkPending += text;
    if (!thinkFlushTimer) thinkFlushTimer = setTimeout(flushThink, 16);
  };
  let flow = null;              // 当前打开的过程流（思考块 + 工具组）
  let flowWrap = null;          // 当前过程组的外层折叠容器
  let flowHead = null;
  let flowLabel = null;
  let flowMeta = null;
  let flowTime = null;
  let flowCaret = null;
  const liveFlows = [];         // 本轮创建的多个过程组（内联交错）
  let answerClosed = false;     // 当前正文段之后已经开过过程组，下一段文字要新建正文段
  row._flows = liveFlows;
  row._flowWrap = null;
  row._flow = null;
  row._flowHead = null;
  row._flowLabel = null;
  row._flowMeta = null;
  row._flowTime = null;
  row._flowCaret = null;
  let toolPending = null;       // 「正在生成工具调用参数」的轻量行
  let sourcesBox = null;
  // 联网搜索 trace：搜索事件可能从多个分支进入，统一懒建一次
  const ensureSearchBox = () => {
    if (sourcesBox) return sourcesBox;
    sourcesBox = buildSearchBox();
    row._wrap.insertBefore(sourcesBox, row._wrap.firstChild);
    return sourcesBox;
  };
  let memNote = null;
  let gotDone = false;          // 是否收到 done 事件（收到就不必在收尾再兜底拉一次 /api/state）
  let doneBlocks = null;        // 服务端落库后的块：流结束时按它重绘一次（V3）
  let doneTiming = null;
  let doneTools = null;
  let doneRunMeta = null;       // 服务端 run_meta（goal / phases / summary / artifacts）
  let doneMsgIdx = null;        // 本轮回复在会话里的消息下标（点击通知时精确定位）
  let streamError = null;       // 流式请求异常（用于后台通知）
  let clientDisconnected = false; // 客户端网络中断（交给自动恢复，不把异常塞进正文）
  let endReason = null;         // 非正常结束时服务端给的原因（长度/网络/轮数/手动停止…）
  let sawError = false;         // 收到过 error 事件：此时不再接受 replace 覆盖
  // 最近一条错误文案。**不立即写进正文**：上游失败后通常会重试，重试成功时
  // 这句错误会残留成一个独立段落（用户看到的「先出现一段中断文字，过一会儿合并」）。
  // 只有整轮结束时一句正文都没有，才把它补进正文，避免空气泡。
  let lastErrText = '';
  let askedNotified = false;    // 本轮是否已提醒过「等你回答」
  // 等待计时：模型思考 / 工具执行期间可能几十秒没有任何正文，
  // 界面必须给出秒数，否则用户分不清「在跑」与「卡死」（见 NOTE 43.89）。
  let phase = 'idle';           // idle | think | tool | output
  let phaseAt = Date.now();     // 当前阶段起点
  let retryWait = null;         // 自动重试的退避倒计时（{until}）；到点后由下一次事件接管
  const streamStart = Date.now();   // 本轮实际开始时刻：过程折叠头显示「工作 X 秒」
  let lastEventAt = Date.now(); // 最后收到任何 SSE 事件（含 tick）的时间
  let lastContentAt = Date.now(); // 最后收到非 tick 事件（步骤/思考/正文/工具）
  let staleShown = false;       // 「15s 连事件都没有」提示是否已显示
  let contentStaleShown = false; // 「15s 没有思考/正文」提示是否已显示
  let waitingApproval = false;  // 正在等用户点「允许 / 拒绝」：不算模型空转
  // 提问卡等待阶段（区别于模型空转）：'' 无 | waiting 等用户回答 | model 用户已作答/超时，等模型继续
  let askState = '';
  let askReason = '';           // answer | dismiss | expired
  let askAnsweredAt = 0;
  let askSlowLogged = false;
  // 后台标签页被冻结时定时器会停摆：切回前台先重置计时基准，
  // 否则会把「刚才没在计时」误判成「连接断了」，一回来就闪一次中断提示。
  const onVisible = () => {
    if (document.hidden) return;
    lastEventAt = Date.now();
    lastContentAt = Date.now();
    staleShown = false;
    contentStaleShown = false;
  };
  // 思考标题节流：流式时最多每 500ms 更新一次；正文长度没明显增长就跳过全文 split。
  let thinkLabelAt = 0;
  const refreshThinkLabel = (box, settled) => {
    if (!box) return;
    const now = Date.now();
    if (!settled && now - thinkLabelAt < 500) return;
    const body = box._body.textContent || '';
    if (!settled && box._labelLen && body.length - box._labelLen < 200) return;
    thinkLabelAt = now;
    box._labelLen = body.length;
    const head = thinkLineSummary(body, settled);
    const step = box._step || 1;
    box._hasSummary = !!head;      // 有摘要后，每秒计时器不再把标题改回「思考中… Ns」
    box._label.textContent = '步骤 ' + step + (head ? ' · ' + head : ' · 思考中');
    // 折叠头只写稳定主体「第 N 步」，思考摘要属于会变的细节，只进状态条。
    if (head) setLive('第 ' + step + ' 步', clipText(head, 60));
  };
  // 过程组：内联在正文流里。每遇到一批过程块新建一个组，正文段出现时关闭。
  const makeFlowRecord = (wrap, body, head, label, status, meta, time, caret, failBtn) => {
    const rec = {
      wrap: wrap, body: body, head: head, label: label, status: status, meta: meta,
      time: time, caret: caret, failBtn: failBtn || null, toggled: false, done: false, collapseScheduled: false,
    };
    liveFlows.push(rec);
    return rec;
  };
  const flowKind = () => String((endReason && endReason.kind) || '');
  // 收尾标题 = 这一轮做了什么（工具摘要 / 思考首句），状态与耗时另有字段
  const flowTitle = (rec) => {
    if (typeof processFoldTitle === 'function') {
      const t = processFoldTitle(rec ? rec.body : flow);
      if (t) return t;
    }
    return '任务过程';
  };
  const styleFlow = (rec, isLast) => {
    if (!rec) return false;
    const kind = flowKind();
    rec.label.textContent = flowTitle(rec);
    const liveSum = rec.head && rec.head.querySelector('.process-fold-summary');
    if (liveSum) liveSum.textContent = '';
    rec.wrap.classList.remove('running');
    rec.wrap.setAttribute('aria-busy', 'false');
    rec.wrap.classList.toggle('done', isLast ? (!kind || kind === 'done') : true);
    rec.wrap.classList.toggle('stopped', isLast && (typeof END_STOP_KINDS !== 'undefined'
        ? END_STOP_KINDS.includes(kind) : ['stopped', 'paused', 'budget'].includes(kind)));
    rec.wrap.classList.toggle('is-older', !isLast);
    const stats = (typeof processStats === 'function')
      ? processStats(rec.body) : { steps: 0, failed: 0 };
    rec.meta.textContent = (typeof flowMetaText === 'function') ? flowMetaText(stats) : '';
    const failKind = typeof END_FAIL_KINDS !== 'undefined'
      ? END_FAIL_KINDS.includes(kind)
      : ['network', 'server', 'error', 'billing'].includes(kind);
    const failed = stats.failed > 0 || (isLast && failKind);
    rec.wrap.classList.toggle('has-fail', failed);
    if (rec.status && typeof foldStatusText === 'function') rec.status.textContent = foldStatusText(kind, failed, false);
    if (rec.time) rec.time.textContent = isLast ? workDuration(Date.now() - streamStart) : '';
    if (typeof syncFoldAria === 'function') syncFoldAria(rec.wrap);
    return failed;
  };
  const scheduleFlowCollapse = (rec, attempt) => {
    if (!rec || rec.toggled || rec.collapseScheduled) return;
    if (rec.wrap.classList.contains('has-fail')) return;
    rec.collapseScheduled = true;
    const tries = Number(attempt) || 0;
    // 用户正在悬停 / 选中过程内容：先不收，1 秒后再看（最多约 1 分钟）
    const waitForUser = () => {
      rec.collapseScheduled = false;
      if (tries < 60) setTimeout(() => scheduleFlowCollapse(rec, tries + 1), 1000);
    };
    // 先闪一下绿边再收起：600ms 太急，用户刚看到最后一步就没了
    setTimeout(() => {
      if (!rec.wrap || !rec.wrap.isConnected || rec.toggled) return;
      if (typeof foldAutoCollapseBlocked === 'function' && foldAutoCollapseBlocked(rec.wrap)) {
        waitForUser();
        return;
      }
      rec.wrap.classList.add('just-done');
      setTimeout(() => {
        if (!rec.wrap || !rec.wrap.isConnected || rec.toggled) return;
        if (typeof foldAutoCollapseBlocked === 'function' && foldAutoCollapseBlocked(rec.wrap)) {
          rec.wrap.classList.remove('just-done');
          waitForUser();
          return;
        }
        rec.wrap.classList.remove('just-done');
        foldTransition(rec.wrap, rec.body, false, {
          cls: 'collapsed', done: () => {
            if (_followBottom && typeof isAtBottom === 'function' && isAtBottom(120)) scrollToBottom(true);
          },
        });
        rec.head.setAttribute('aria-expanded', 'false');
        if (typeof syncFoldAria === 'function') syncFoldAria(rec.wrap);
      }, 520);
    }, 620);
  };
  const finalizeFlow = (rec, isLast) => {
    if (!rec || rec.done) return;
    rec.done = true;
    const failed = styleFlow(rec, isLast);
    // 过程默认收起，用户自己点开才展开；用户手动打开过的组保持不动。
    if (!failed && !isLast) scheduleFlowCollapse(rec);
  };
  const closeCurrentFlow = () => {
    if (!flowWrap || !flow) return;
    const rec = liveFlows[liveFlows.length - 1];
    finalizeFlow(rec, false);
    flow = null;
    flowWrap = null;
    flowHead = null;
    flowLabel = null;
    flowMeta = null;
    flowTime = null;
    flowCaret = null;
    row._flowWrap = null;
    row._flow = null;
    row._flowHead = null;
    row._flowLabel = null;
    row._flowMeta = null;
    row._flowTime = null;
    row._flowCaret = null;
  };
  /* 只含「步骤 N」占位、还没有任何工具/思考/旁白的过程折叠是空壳（例如无思考步骤
     直接吐正文、或 finish 后的收尾回合）。收掉它，别在流式中途留一个空白「任务过程」盒。 */
  const dropEmptyProcessFlow = () => {
    if (!flowWrap || !flow || !flowWrap.isConnected) return;
    if (flow.querySelector('.tool-card, .skcard, .explore-batch-card, .ask-card, .think, .proc-text')) return;
    const idx = liveFlows.findIndex((r) => r.wrap === flowWrap);
    if (idx >= 0) liveFlows.splice(idx, 1);
    flowWrap.remove();
    flow = null;
    flowWrap = null;
    flowHead = null;
    flowLabel = null;
    flowMeta = null;
    flowTime = null;
    flowCaret = null;
    row._flowWrap = null;
    row._flow = null;
    row._flowHead = null;
    row._flowLabel = null;
    row._flowMeta = null;
    row._flowTime = null;
    row._flowCaret = null;
  };
  const newAnswerSegment = (start) => {
    // 所有助手文本都留在过程折叠外的正文段，过程事件只收口当前段；
    // 不再把已显示的文字降级 / 搬进 .process-fold。
    if (c) c.classList.remove('streaming');
    const seg = document.createElement('div');
    seg.className = 'content streaming';
    const anchor = (typing && typing.parentNode === row._wrap) ? typing : null;
    row._wrap.insertBefore(seg, anchor);
    if (typeof placeRunEvidence === 'function') placeRunEvidence(row);
    row._secs.push(seg);
    c = seg;
    row._content = c;
    liveBox = null;
    tailBox = null;
    textNode = null;
    segStart = Math.max(0, Number(start) || 0);
    liveRendered = segStart;
    revealPos = segStart;
    c.appendChild(cur);
    answerClosed = false;
  };
  /* 过程阶段开始前收口当前正文段：正文留在原地（过程折叠外），只重置增量状态，
     下一次 delta 另起新的正文段。避免正文被搬进过程流造成阅读位置跳变。 */
  const sealAnswerSegment = () => {
    if (paintTimer) { clearTimeout(paintTimer); paintTimer = 0; }
    flushReveal();
    if (c && c.classList) c.classList.remove('streaming');
    liveBox = null;
    tailBox = null;
    textNode = null;
    segStart = acc.length;
    liveRendered = acc.length;
    revealPos = acc.length;
    answerClosed = true;
  };
  // 流式节点也带时间：与历史回显一致，收尾重排时同一位置不会突然多出 / 少掉时间。
  const liveTs = () => Math.floor(Date.now() / 1000);
  const stampProc = (el, headSel) => {
    if (!el || typeof appendProcTime !== 'function') return;
    appendProcTime(el.querySelector(headSel), liveTs());
  };
  const ensureFlow = () => {
    if (flow) return flow;
    flowWrap = document.createElement('div');
    flowWrap.className = 'process-fold running live collapsed';
    flowWrap.setAttribute('aria-busy', 'true');
    // 与历史回显共用一个头部构造，避免两边字段 / 顺序各写一套
    const parts = buildFoldHead({ title: '正在处理…', status: '进行中' });
    const head = parts.head;
    const title = parts.title;
    const meta = parts.meta;
    const time = parts.time;
    const failBtn = parts.failBtn;
    const caret = parts.caret;
    const body = document.createElement('div');
    body.className = 'chat-flow process-fold-body';
    const bodyId = 'pf-live-' + (++_liveFoldSeq);
    body.id = bodyId;
    head.setAttribute('aria-controls', bodyId);
    flowWrap.appendChild(head);
    flowWrap.appendChild(body);
    // 闭包里必须用这一条自己的 wrap：外层 flowWrap 会在下一次 ensureFlow 时被改指向新折叠，
    // 否则点旧折叠会去折叠「最后一条」（表现为打开第 4 条却看到最后一步）。
    const selfWrap = flowWrap;
    failBtn.onclick = (e) => {
      e.stopPropagation();
      if (typeof jumpToFoldFailure === 'function') jumpToFoldFailure(selfWrap, body);
    };
    // 过程折叠放在回答正文之前（回答优先）；只在不存在时插入一次。
    const firstAns = row._wrap.querySelector(':scope > .content');
    const anchor = (firstAns && firstAns.parentNode === row._wrap)
      ? firstAns
      : ((typing && typing.parentNode === row._wrap) ? typing : null);
    row._wrap.insertBefore(flowWrap, anchor);
    if (typeof placeRunEvidence === 'function') placeRunEvidence(row);
    const rec = makeFlowRecord(flowWrap, body, head, title, parts.status, meta, time, caret, failBtn);
    const toggle = () => {
      rec.toggled = true;
      const next = !foldIsOpen(selfWrap, 'collapsed');
      if (next && window.__chatReach && typeof window.__chatReach.markExpand === 'function') {
        try { window.__chatReach.markExpand(selfWrap); } catch (e) { /* 忽略 */ }
      }
      if (next && typeof pauseProcessFollow === 'function') pauseProcessFollow(selfWrap);
      if (next && typeof syncRunSheet === 'function') syncRunSheet(selfWrap, true);
      foldTransition(selfWrap, body, next, {
        cls: 'collapsed', ms: 180,
        done: () => { if (!next && typeof syncRunSheet === 'function') syncRunSheet(selfWrap, false); },
      });
      if (next && typeof expandFoldSteps === 'function') expandFoldSteps(body);
      head.setAttribute('aria-expanded', next ? 'true' : 'false');
      if (typeof syncFoldAria === 'function') syncFoldAria(selfWrap);
    };
    head.onclick = toggle;
    makeClickable(head, toggle, '展开 / 收起过程');
    head.setAttribute('aria-expanded', 'false');
    if (typeof syncFoldAria === 'function') syncFoldAria(flowWrap);
    flow = body;
    flowHead = head;
    flowLabel = title;
    flowMeta = meta;
    flowTime = time;
    flowCaret = caret;
    row._flowWrap = flowWrap;
    row._flow = body;
    row._flowHead = head;
    row._flowLabel = title;
    row._flowMeta = meta;
    row._flowTime = time;
    row._flowCaret = caret;
    answerClosed = true;
    if (typeof applyRunEnvelope === 'function') {
      try { applyRunEnvelope(row); } catch (e) { /* 运行头增强失败不影响流式 */ }
    }
    return flow;
  };
  const clearToolPending = () => {
    if (toolPending) {
      toolPending.remove();
      toolPending = null;
    }
  };
  const fmtBytes = (n) => {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return Math.round(n / 1024) + ' KB';
    return (Math.round(n / 1048576 * 10) / 10) + ' MB';
  };
  // 本轮结束：所有内联过程组收尾；最后一组带整轮耗时 / 结束原因。
  const foldLiveProcess = () => {
    if (!liveFlows.length) return;
    const lastIdx = liveFlows.length - 1;
    liveFlows.forEach((rec, i) => {
      if (i === lastIdx) return;
      if (!rec.done) finalizeFlow(rec, false);
    });
    const last = liveFlows[lastIdx];
    if (!last.done) finalizeFlow(last, true);
    else styleFlow(last, true);          // 已因正文开始而提前收起：只更新标题 / 统计
    liveFlows.forEach((rec) => {
      if (!rec.body.childNodes.length) rec.wrap.remove();
    });
    flow = null;
    flowWrap = null;
    flowHead = null;
    flowLabel = null;
    flowMeta = null;
    flowTime = null;
    flowCaret = null;
    row._flowWrap = null;
    row._flow = null;
    row._flowHead = null;
    row._flowLabel = null;
    row._flowMeta = null;
    row._flowTime = null;
    row._flowCaret = null;
  };
  // 收尾当前思考块：空的直接去掉，别留一个空壳占位；
  // 非空的标题换成一行摘要（点开还能看全文）。
  const closeThink = (label) => {
    if (!thinkBox) return;
    flushThink();
    const text = thinkBox._body.textContent || '';
    if (!text.trim()) thinkBox.remove();
    else {
      // 用户正在看 / 选中思考内容时保持展开，别把正在读的内容收走
      if (!(typeof foldAutoCollapseBlocked === 'function' && foldAutoCollapseBlocked(thinkBox))) {
        foldTransition(thinkBox, thinkBox._body, false, { cls: 'open', positive: true, ms: 180 });
      }
      const head = thinkLineSummary(text, true);
      const step = thinkBox._step || 1;
      thinkBox._hasSummary = !!head;
      thinkBox._label.textContent = head
        ? ('步骤 ' + step + ' · ' + head)
        : (label || ('步骤 ' + step + ' · 已思考'));
    }
    thinkBox = null;
  };
  // 把正文容器切成两块：liveBox（已定稿，只追加）+ tailBox（未完成，节流重渲染）
  const ensureLive = () => {
    if (liveBox) return;
    c.style.whiteSpace = '';      // 块级渲染不再需要保留源码换行
    c.textContent = '';           // 清掉呼吸点 / 续写模式的纯文本起点
    liveBox = document.createElement('div');
    liveBox.className = 'md-live';
    tailBox = document.createElement('div');
    tailBox.className = 'md-tail';
    c.appendChild(liveBox);
    c.appendChild(tailBox);
    c.appendChild(cur);           // 光标始终停在最后一个块之后
    textNode = null;
  };
  // 从 from 往后找最后一个可定稿的块边界。围栏 / 列表 / 引用 / 缩进 / 表格 /
  // HTML 块都只在真正闭合后才切；尾巴区从切点整体重渲染当前未闭合块，
  // 不再把片段单独解析（嵌套结构被拦腰截断的根因）。
  const scanLive = (text, from) => scanStreamBlocks(text, from);
  // 流式时把「可能是协议标记的前半截」压在缓冲里：
  // 模型吐 `<tool calls>` 或 ```tool 是分片到达的，直接上屏会先闪出 `<tool cal` / ```to
  // 再被收尾替换掉。这里只压很短的尾巴（<64 字符），一旦出现 `>` 或不像标记就立刻放行。
  const holdBackPartialMarker = (tail) => {
    let cut = tail.length;
    const lt = tail.lastIndexOf('<');
    if (lt >= 0 && tail.indexOf('>', lt) < 0) {
      const frag = tail.slice(lt);
      if (frag.length < 64 && /^<\/?\s*[A-Za-z][\w:.\-\u4e00-\u9fff]*(\s[^<>]*)?$/.test(frag)
          && /tool|parameter|invoke|function_calls|thinking|antml/i.test(frag)) {
        cut = lt;
      }
    }
    const m = /(^|\n)([ \t]*)(`{1,3}|~{1,3})([A-Za-z+-]*)$/.exec(tail.slice(0, cut));
    if (m) {
      const w = (m[4] || '').toLowerCase();
      const prefixes = ['t', 'to', 'too', 'tool', 'tool_', 'tool_c', 'tool_ca',
        'tool_cal', 'tool_call', 'tool_calls', 'j', 'js', 'jso', 'json'];
      if (prefixes.some((x) => x.startsWith(w))) cut = m.index + m[1].length;
    }
    return tail.slice(0, cut);
  };
  // 用户正在尾巴区里选字：这一帧不能重建，否则 innerHTML 会把选区清掉。
  // 松手（选区塌陷 / 移出）后下一帧自动补上，最多晚 120ms。
  const selectionInside = (node) => {
    if (!node) return false;
    try {
      const sel = window.getSelection && window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
      const r = sel.getRangeAt(0);
      return node.contains(r.startContainer) || node.contains(r.endContainer);
    } catch (e) { return false; }
  };
  const paintLive = () => {
    paintTimer = 0;
    if (!liveBox) return;
    if (selectionInside(tailBox)) { paintTimer = setTimeout(paintLive, 120); return; }
    lastPaintAt = Date.now();
    // 用跟随状态而不是当前高度：这一帧内容已经长高了，再算 isAtBottom 会误判成「用户在看历史」
    const wasAtBottom = isCur() && _followBottom;
    const view = acc.slice(0, revealPos);      // 只渲染「已经追上来的」部分
    const { cut, fence } = scanLive(view, liveRendered);
    tailFence = fence;
    const next = cut;
    if (next > liveRendered) {
      const html = safeRenderMarkdown(view.slice(liveRendered, next));
      if (html) {
        // 只处理这次新增的片段：长回答下每帧全量扫描已上屏正文是主要的卡顿来源
        const tmp = document.createElement('div');
        tmp.innerHTML = html;
        if (sourcesBox && typeof decorateCitations === 'function') decorateCitations(tmp, sourcesBox);
        if (window.enhanceRichMedia) window.enhanceRichMedia(tmp);
        while (tmp.firstChild) liveBox.appendChild(tmp.firstChild);
      }
      liveRendered = next;
    }
    const tail = holdBackPartialMarker(view.slice(liveRendered));
    if (tail.length > TAIL_RENDER_MAX) {
      // 尾巴长到这个程度还没有块边界（超长段落 / 代码 / 列表）：
      // 不再按换行硬切（会把列表、表格拦腰截断），整段退回纯文本等块闭合。
      tailBox.className = 'md-tail plain';
      tailBox.textContent = tail;
    } else if (!fence && tailIsPlain(tail)) {
      // 纯文本快通道：没有换行、也没有任何 Markdown 标记时直接写 textContent。
      // 省掉每帧的 Markdown 解析 + innerHTML 重建（长回答时这是主要的掉帧来源）；
      // 单行纯文本用两种方式渲染结果一致，不会出现「先原始后变格式」的跳变。
      tailBox.className = 'md-tail plain';
      tailBox.textContent = tail;
    } else {
      tailBox.className = 'md-tail';
      tailBox.innerHTML = safeRenderMarkdown(tail);
      if (sourcesBox && typeof decorateCitations === 'function') decorateCitations(tailBox, sourcesBox);
      if (window.enhanceRichMedia) window.enhanceRichMedia(tailBox);
    }
    // 输出阶段把「已经上屏多少字」带上，让用户看到确实在推进
    if (phase === 'output') setLive('正在输出', revealPos + ' 字');
    if (wasAtBottom) {
      if (typeof followScroll === 'function') followScroll();
      else scrollToBottom(true);
    }
  };
  /* 结构安全网：增量渲染只是数据的一份投影。偏移 / 挂载关系一旦对不上，
     当场重建当前正文段，而不是等整轮结束的全量重排「自己好起来」。 */
  let lastAuditAt = 0;
  const repaintSegment = () => {
    if (!c || !c.isConnected) return;
    if (paintTimer) { clearTimeout(paintTimer); paintTimer = 0; }
    if (revealRaf) { cancelAnimationFrame(revealRaf); revealRaf = 0; }
    c.textContent = '';
    liveBox = null;
    tailBox = null;
    textNode = null;
    liveRendered = Math.max(0, Math.min(liveRendered, acc.length));
    revealPos = Math.max(liveRendered, Math.min(revealPos, acc.length));
    ensureLive();
    paintLive();
    startReveal();
  };
  const auditLiveStructure = () => {
    if (!liveEnabled || !c || !c.isConnected || !liveBox) return;
    if (selectionInside(tailBox)) return;      // 正在选字：等松手后再查
    const bad = !liveBox.isConnected || !tailBox || !tailBox.isConnected
      || liveBox.parentNode !== c || tailBox.parentNode !== c || cur.parentNode !== c
      || liveRendered < 0 || revealPos < liveRendered || revealPos > acc.length;
    if (!bad) return;
    if (window.console && console.warn) {
      console.warn('[stream] 正文增量偏移异常，重建当前段', {
        segStart, liveRendered, revealPos, acc: acc.length,
      });
    }
    repaintSegment();
  };
  // 重绘间隔自适应：短尾按 30fps 追；长尾 / 未闭合代码围栏 / 后台标签页逐档降频，
  // 保证「看起来连续」的同时不把主线程占满。
  const paintGapFor = (tailLen) => {
    if (document.hidden) return PAINT_MS_HIDDEN;
    if (tailFence) return PAINT_MS_FENCE;
    if (tailLen > 1200) return PAINT_MS_LONG;
    return PAINT_MS;
  };
  const schedulePaint = () => {
    if (paintTimer) return;
    const gap = paintGapFor(Math.max(0, acc.length - liveRendered));
    const wait = Math.max(0, gap - (Date.now() - lastPaintAt));
    paintTimer = setTimeout(paintLive, wait);
  };
  // 揭示节奏：积压越多追得越快。2 字/帧 ≈ 120 字/秒 是「读起来像在写」的舒适区，
  // 48 字/帧 ≈ 2900 字/秒 是兜底上限；两者都远低于网络到达速度时才需要追赶。
  const REVEAL_MIN = 2;
  const REVEAL_MAX = 48;
  const revealTick = () => {
    revealRaf = 0;
    if (!liveEnabled || !liveBox) return;
    const backlog = acc.length - revealPos;
    if (backlog <= 0) return;
    const step = Math.min(REVEAL_MAX, Math.max(REVEAL_MIN, Math.ceil(backlog / 8)));
    revealPos = Math.min(acc.length, revealPos + step);
    schedulePaint();
    if (revealPos < acc.length) revealRaf = requestAnimationFrame(revealTick);
  };
  const startReveal = () => {
    if (!liveEnabled || revealRaf) return;
    if (reduceMotion) {
      revealPos = acc.length;
      schedulePaint();
      return;
    }
    if (revealPos >= acc.length) return;
    revealRaf = requestAnimationFrame(revealTick);
  };
  // 需要「立刻全部上屏」的时刻（提问卡插入、收尾重排、停止输出）：别让动画拖住逻辑
  const flushReveal = () => {
    if (revealRaf) { cancelAnimationFrame(revealRaf); revealRaf = 0; }
    if (revealPos !== acc.length) revealPos = acc.length;
    if (liveEnabled && liveBox) paintLive();
  };
  /* 过程阶段开始：当前正文段到此收口，但不搬走任何文本。
     所有助手文本都留在正文流；过程组只收接下来的思考 / 工具卡。 */
  const beginProcessPhase = (toolName) => {
    if (!String(toolName || '').trim()) return;   // 名字还没到：等 tool 事件
    if (isFinishTool(toolName)) return;           // finish 不产生过程卡，正文继续
    flushReveal();                                // 先把已收到的字全部落屏
    auditLiveStructure();                         // 收口前对一次账，错位就重建这段
    sealAnswerSegment();                          // 正文留在原地，不搬进过程折叠
    ensureFlow();
  };
  // 增量写入正文（首次调用时把呼吸点换成文本节点）
  const pushText = (t) => {
    if (answerClosed) {
      // 纯空白（步骤之间补的段落分隔）先不单独开正文段：否则每次 step 都会新建一个
      // 只有空行的 .content，过程折叠之间就是大片空行；等真正的文字到了再开一段。
      if (!String(t || '').trim()) return;
      newAnswerSegment(Math.max(0, acc.length - String(t || '').length));
    }
    if (String(t || '').trim()) {
      clearAnswerPlaceholder();
      if (window.__chatReach && typeof window.__chatReach.markAnswerVisible === 'function') {
        try { window.__chatReach.markAnswerVisible(c); } catch (e) { /* 忽略 */ }
      }
    }
    keepLiveLast();                 // 状态条常驻在正文下方，直到本轮结束
    const tip = c.querySelector('.recognize-tip');
    if (tip) tip.remove();
    if (!liveEnabled) {
      if (!textNode) {
        textNode = document.createTextNode('');
        c.insertBefore(textNode, cur.parentNode ? cur : null);
        c.appendChild(cur);       // 光标始终跟在文本末尾
      }
      textNode.appendData(t);
      return;
    }
    ensureLive();
    if (Date.now() - lastAuditAt > 250) {   // 每 250ms 对一次账，成本可忽略
      lastAuditAt = Date.now();
      auditLiveStructure();
    }
    schedulePaint();             // acc 已累加，这里只触发重绘
    startReveal();               // 按帧把新到的文字「写」上屏
  };
  // 提问卡属于交互卡：永远置顶且默认展开，不进入过程折叠。
  const splitAtAsk = (card) => {
    if (paintTimer) { clearTimeout(paintTimer); paintTimer = 0; }
    flushReveal();                                    // 尾巴先落屏，别丢字
    segStart = acc.length;
    liveRendered = acc.length;
    revealPos = acc.length;
    closeCurrentFlow();                               // 提问之前的过程组到此为止
    if (c && c.classList) c.classList.remove('streaming');
    if (typeof pinInteractionCard === 'function') {
      pinInteractionCard(row._wrap, card);
    } else {
      row._wrap.insertBefore(card, row._wrap.firstChild || null);
    }
    row._asks.push(card);
    answerClosed = true;
    liveBox = null;
    tailBox = null;
    textNode = null;
    if (c) c.appendChild(cur);
    followProcessStep(card);
  };
  // 每秒刷新等待时长。后端每 5 秒一个 tick，所以「15 秒没有任何事件」
  // 基本只可能是通道断了 —— 这是「慢」与「断」唯一能区分开的信号。
  const waiter = setInterval(() => {
    if (!isCur()) return;                    // 后台会话不折腾 DOM
    const now = Date.now();
    // 过程折叠头的实时耗时：收起时也刷，让用户知道后台还在跑（状态点同时在脉冲）
    if (row._flowTime && row._flowWrap && row._flowWrap.isConnected) {
      row._flowTime.textContent = '已 ' + Math.max(1, Math.round((now - streamStart) / 1000)) + 's';
    }
    // 自动重试的退避期：显示倒计时，别让「上游空转 15s」的提示抢在前面
    if (retryWait) {
      const left = Math.ceil((retryWait.until - now) / 1000);
      if (left > 0) {
        setLiveSec('等待 ' + left + 's');
        return;
      }
      retryWait = null;
    }
    const idle = now - lastEventAt;
    if (idle > 15000) {
      const sec = Math.round(idle / 1000);
      if (!staleShown) {
        staleShown = true;
        if (typeof gmObsLog === 'function') gmObsLog('idle_no_event', { sec: Math.round(idle / 1000) });
        setLive('连接中断，正在自动重连');
        if (thinkBox) thinkBox._label.textContent = '连接中断，正在自动重连…';
        // 15 秒一个字节都没有（连 tick 都没有）：这条连接已经死了，
        // 继续 await reader.read() 会让 finally 永远不执行 —— 「正在输出…」残留、
        // 停止键也点不动。这里主动断开，交给 finally → keepRecovering 补状态。
        if (ac) {
          console.warn('[stream] 15s 无事件，断开会话流以触发恢复 sid=' + sid);
          if (typeof gmObsLog === 'function') gmObsLog('abort_idle', { sec: Math.round(idle / 1000) });
          try { ac.abort(); } catch (e) { /* 已断开 */ }
          localAborted = true;
        }
      }
      // 计时必须继续走，不能冻在第一次提示的 16s
      setLiveSec(sec + 's');
      if (thinkBox && !thinkBox._hasSummary) thinkBox._label.textContent = '连接中断，正在自动重连… 已 ' + sec + 's';
      return;
    }
    staleShown = false;
    // 连接活着（tick 在来），但一直没有思考 / 正文 / 工具：这才是「上游空转」。
    // 以前 15 秒提示用的是 lastEventAt，tick 每 5 秒续命，所以永远不触发。
    const contentIdle = now - lastContentAt;
    // 提问卡等待阶段：等用户回答 / 用户已答等模型继续，都属于预期等待，不算模型空转，
    // 绝不触发「模型尚未产出思考或正文」。
    if (askState === 'waiting') {
      setLive('模型正在等待你的回答');
      setLiveSec('');
      contentStaleShown = false;
      return;
    }
    if (askState === 'model') {
      const waited = Math.max(0, now - askAnsweredAt);
      contentStaleShown = false;
      if (waited <= 15000) {
        setLive(askModelCopy());
        setLiveSec('');
      } else if (waited <= 45000) {
        setLive('模型正在组织后续回复…');
        setLiveSec(Math.round(waited / 1000) + 's');
        if (waited > 20000) setAva('waiting');
      } else {
        setLive('模型响应较慢，仍在等待…');
        setLiveSec(Math.round(waited / 1000) + 's');
        setAva('waiting');
        if (!askSlowLogged) {
          askSlowLogged = true;
          if (typeof gmObsLog === 'function') gmObsLog('ask_wait_slow', { sec: Math.round(waited / 1000) });
        }
      }
      return;
    }
    // 工具调用参数正在生成：状态条已经显示工具名 + 大小；超过 15s 没新分片再提示
    if (phase === 'toolgen') {
      if (contentIdle > 15000) {
        setLive('工具调用生成中');
        setLiveSec(Math.round(contentIdle / 1000) + 's');
      }
      return;
    }
    // 工具正在跑 / 等用户审批时不算「模型没产出」
    if (phase !== 'tool' && !waitingApproval && contentIdle > 15000) {
      if (!contentStaleShown) {
        contentStaleShown = true;
        if (typeof gmObsLog === 'function') gmObsLog('idle_no_content', { sec: Math.round(contentIdle / 1000) });
        setLive('模型尚未产出思考或正文');
      }
      setLiveSec(Math.round(contentIdle / 1000) + 's');
      if (thinkBox && !thinkBox._hasSummary) {
        thinkBox._label.textContent = '等待模型产出… ' + Math.round(contentIdle / 1000) + 's';
      }
      return;
    }
    contentStaleShown = false;
    // 超过 20 秒没有新内容：头像从“思考”转成“陪你等”，呼吸更深，不催。
    if (contentIdle > 20000 && phase !== 'idle' && !waitingApproval) setAva('waiting');
    if (phase !== 'think' && phase !== 'tool') { setLiveSec(''); return; }
    const sec = Math.max(1, Math.round((now - phaseAt) / 1000));
    setLiveSec(sec + 's');
    if (phase === 'think' && thinkBox && !thinkBox._hasSummary) {
      // 还没有思考摘要时才显示「思考中… Ns」；有摘要后标题保持摘要，秒数在状态条里
      thinkBox._label.textContent = '步骤 ' + (thinkBox._step || 1) + ' · 思考中… ' + sec + 's';
    } else if (phase === 'tool' && row._toolGroup) {
      const t = row._toolGroup.el.querySelector('.tool-group-title');
      if (t) t.textContent = (row._toolGroup.el._titleBase || '') + ' · 已 ' + sec + 's';
    }
  }, 1000);
  // 计时器与前台监听一起收：流结束（done / 异常 / 恢复）后不再重复判定
  const stopWaiter = () => {
    clearInterval(waiter);
    document.removeEventListener('visibilitychange', onVisible);
  };
  document.addEventListener('visibilitychange', onVisible);
  // fetch 的中断句柄：停止超时 / 连接长时间无事件时主动断开，
  // 保证 finally 一定执行（清掉「正在输出…」），而不是无限 await reader.read()。
  const ac = (typeof AbortController === 'function') ? new AbortController() : null;
  let localAborted = false;     // 本端主动断开：不计入「请求失败」文案
  let busyRejected = false;     // 服务端回 409（已在生成 / 正在压缩）：本条没有落库
  let busyMessage = '';         // 409 的服务端说明（提示用户为什么不发）
  // 非 2xx 的明确拒绝（400/403/404/500…）：请求根本没被受理，后台不会有任务在跑。
  // 不能把它当成「连接提前结束」去挂 attach 轮询，否则界面会假进入「后台运行中」。
  let httpRejected = false;
  let attachGone = false;       // 接管模式：服务端已没有运行中的任务
  if (stRef) {
    stRef.abort = () => {
      localAborted = true;
      try { if (ac) ac.abort(); } catch (e) { /* 已断开 */ }
    };
  }
  try {
    let res;
    if (attach) {
      // 接管模式：不发送新消息，只从 since 回放服务端已产生的事件，再继续跟随到 done
      res = await fetch('/api/chat/attach', {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), signal: ac ? ac.signal : undefined,
        body: JSON.stringify({ session_id: sid, since: attach.since || 0 }),
      });
      if (!res.ok || !res.body) {
        // 404 = 没有可接管的任务（已经结束 / 已过期）：按正常收尾，不往正文写错误
        const gone = new Error('没有正在运行的任务');
        gone.__attachGone = true;
        throw gone;
      }
    } else {
      res = await fetch('/api/chat', {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), signal: ac ? ac.signal : undefined,
        body: JSON.stringify(Object.assign({
          session_id: sid, client_msg_id: turnId, think_enabled: !!state.thinkEnabled,
          think_level: state.thinkLevel || 'high', search_enabled: !!state.searchEnabled,
          ui_context: currentUiContext() || undefined, problems: (extra && (
            (typeof extra.content === 'string' && extra.content.indexOf('@problems') >= 0)
            || (Array.isArray(extra.refs) && extra.refs.some((r) => r && r.type === 'problems'))
          )) ? currentProblems() : undefined,
        }, extra || {})),
      });
      if (!res.ok) {
        let msg = 'HTTP ' + res.status;
        httpRejected = true;
        try {
          const j = await res.json();
          if (j && j.message) msg = j.message;
          else if (j && j.error === 'busy') msg = '该会话正在生成中，请稍候。';
          // 409 = 这一条根本没进后端：本地追加的用户消息是幽灵数据，
          // 收尾时要按服务端会话重画，并把「生成中 + 停止键」恢复出来。
          if (res.status === 409 || (j && j.error === 'busy')) {
            busyRejected = true;
            busyMessage = msg;
          }
        } catch (e) { /* 非 JSON 响应，忽略 */ }
        throw new Error(msg);
      }
      setSendBusy(false);              // 后端已受理（拿到响应头），发送按钮复原
    }
    await readSSE(res, (obj) => {
        lastEventAt = Date.now();          // 任何事件都算「后端还活着」
        if (stRef) stRef.lastEvent = lastEventAt;   // 手动压缩据此判断「本轮是否还在跑」
        if (obj.type !== 'tick') {
          lastContentAt = Date.now();      // tick 不算内容：空心跳不能掩盖「没有产出」
          contentStaleShown = false;
          waitingApproval = false;
          // 除重复的 ask（回放/重挂）外，任何新事件都代表提问等待阶段结束
          if (askState && obj.type !== 'ask') clearAskState();
        }
        if (obj.type === 'tick') {
          // 后端存活心跳（每 5 秒一条）：只用来刷新 lastEventAt，不渲染
        } else if (obj.type === 'recalling') {
          // 记忆检索（装配阶段，通常 <200ms；检索池大或模型挑选时可能几秒）
          if (!row._recallTip) {
            row._recallTip = document.createElement('span');
            row._recallTip.className = 'recognize-tip';
            row._recallTip.textContent = '正在检索记忆…';
            c.appendChild(row._recallTip);
          }
        } else if (obj.type === 'doc_parsing') {
          docChipRender(obj, 'parsing');
          const _cnt = obj.count ? ('（' + ((Number(obj.index) || 0) + 1) + '/' + obj.count + '）') : '';
          setLive('正在解析附件' + _cnt, obj.name || '附件');
          scrollToBottom();
        } else if (obj.type === 'doc_progress') {
          // 逐页进度：长 PDF / 扫描件解析可能要几十秒，状态条必须持续动，否则像卡死
          docChipRender(obj, 'progress');
          if (obj.total) {
            const stageLabel = ({ text: '读取', render: '渲染', ocr: '识别' })[obj.stage] || '解析';
            setLive('正在' + stageLabel + '附件', obj.done + '/' + obj.total + ' 页 · ' + (obj.name || ''));
          }
        } else if (obj.type === 'doc_ok') {
          docChipRender(obj, obj.error ? 'error' : 'ok');
          if (obj.warn && !obj.error) toast('附件已读入：' + obj.warn);
          scrollToBottom();
        } else if (obj.type === 'recognizing') {
          const tip = document.createElement('span');
          tip.className = 'recognize-tip';
          tip.innerHTML = icon('image')
            + (obj.mode === 'vision' ? ' 正在识别图片内容…' : ' 正在看图…');
          // 注意：typing 是 row._wrap 的子节点，不在 c 里；以前 c.insertBefore(tip, typing)
          // 会直接抛 NotFoundError，把整条流打断 —— 表现为发完图片后界面静默、只能切会话重看。
          c.appendChild(tip);
          scrollToBottom();
        } else if (obj.type === 'searching') {
          ensureSearchBox();
          if (sourcesBox) sourcesBox._label.textContent = '联网搜索中…';
          scrollToBottom();
        } else if (obj.type === 'search_queries') {
          ensureSearchBox();
          if (sourcesBox) searchSetQueries(sourcesBox, obj.queries || []);
          scrollToBottom();
        } else if (obj.type === 'search_hits') {
          if (sourcesBox) searchSetHits(sourcesBox, obj.count);
        } else if (obj.type === 'search_fetching') {
          if (sourcesBox) searchSetFetching(sourcesBox, obj.total);
        } else if (obj.type === 'search_read') {
          // 边读边把「浏览页面」的标题链接与站点 favicon 补进去
          if (sourcesBox) searchAddPage(sourcesBox, obj);
          scrollToBottom();
        } else if (obj.type === 'search_reuse') {
          ensureSearchBox();
          if (sourcesBox) {
            sourcesBox._label.textContent = '复用上一轮来源';
            appendSearchSources(sourcesBox, obj.items, { keepHits: true });
          }
          scrollToBottom();
        } else if (obj.type === 'sources') {
          ensureSearchBox();
          if (sourcesBox) appendSearchSources(sourcesBox, obj.items);
          scrollToBottom();
        } else if (obj.type === 'search_error') {
          // 同一轮里可能已经搜过一两次：只加一行提示，别把整张卡片（含前面搜到的来源）删掉
          if (sourcesBox) {
            searchWarn(sourcesBox, obj.message);
            scrollToBottom();
          } else {
            const note = document.createElement('div');
            note.className = 'search-note';
            note.textContent = obj.message;
            row._wrap.insertBefore(note, row._wrap.firstChild);
            scrollToBottom();
          }
        } else if (obj.type === 'usage') {
          row._usageData = obj.usage;
          if (!row._usageEl) {
            row._usageEl = (typeof ensureUsageEl === 'function') ? ensureUsageEl(row) : null;
            if (!row._usageEl) {
              row._usageEl = document.createElement('div');
              row._usageEl.className = 'usage-line';
            }
            if (!row._usageEl.parentNode) row._wrap.appendChild(row._usageEl);
          }
          setUsage(row._usageEl, obj.usage, row._doneAt, usageCalls({ timing: row._timing || {} }), row._timing || null);
        } else if (obj.type === 'timing') {
          // 请求链路埋点：分段耗时（load / assemble / doc / compress / first_token / total），
          // 只输出到控制台供排查，不打扰界面；同时留给用量行标「N 次调用累计」。
          row._timing = obj.timing || null;
          if (window.console && console.debug) console.debug('[timing]', obj.timing);
        } else if (obj.type === 'step') {
          // 每一步开始：上一步的思考收尾、工具组换新，过程按时间线往下排
          setAva('thinking');
          clearToolPending();
          if (thinkBox) closeThink('步骤 ' + (thinkBox._step || 1) + ' · 已思考');
          dropEmptyProcessFlow();
          if (row._toolGroup) autoCollapseToolGroup(row._toolGroup);
          row._toolGroup = null;
          row._toolStep = obj.n || 0;
          if (row._recallTip) { row._recallTip.remove(); row._recallTip = null; }
          // 收口上一轮正文段（正文留在过程折叠外），下一步的文字必须另起 .content 段。
          sealAnswerSegment();
          if (acc && acc.slice(-2) !== '\n\n') acc += '\n\n';
          segStart = acc.length;
          liveRendered = acc.length;
          revealPos = acc.length;
          thinkBox = buildThinkBlock('', false);
          thinkBox._step = obj.n || 0;
          thinkBox._label.textContent = '步骤 ' + (obj.n || 1) + ' · 思考中…';
          setLive('第 ' + (obj.n || 1) + ' 步 · 思考中');
          setLiveSec('');
          phase = 'think';
          phaseAt = Date.now();
          ensureFlow().appendChild(thinkBox);
          stampProc(thinkBox, '.think-head');
          followProcessStep(thinkBox);
        } else if (obj.type === 'subagent_start') {
          const s = subagentRow(obj.id, obj.group);
          if (s) {
            s.t0 = Date.now();
            s.el.style.setProperty('--depth', String(Math.max(0, Number(obj.depth) || 0)));
            const role = s.el.querySelector('.subagent-role');
            role.textContent = (obj.name && obj.name !== obj.role)
              ? obj.name
              : (SUB_ROLE[obj.role] || obj.name || (obj.role ? String(obj.role) : '子代理'));
            role.dataset.role = obj.role || 'reader';
            const askEl = s.el.querySelector('.subagent-ask');
            askEl.textContent = obj.ask || '';
            askEl.title = obj.ask || '';
            s.el.querySelector('.subagent-step').textContent = (obj.fork && obj.prefix_tokens)
                ? ('继承上下文 ' + Math.round(obj.prefix_tokens / 1000) + 'k …')
                : '开始…';
            subagentSummary(s.group);
            if (s && s.el) followProcessStep(s.el);
            else scrollToBottom();
          }
        } else if (obj.type === 'subagent_step') {
          const s = subagentOf(obj);
          if (s && s.el) {
            s.el.querySelector('.subagent-step').textContent = (obj.tool || '') + (obj.target ? ' · ' + obj.target : '');
          }
        } else if (obj.type === 'subagent_done') {
          const s = subagentOf(obj);
          if (s && s.el) {
            const ok = !!obj.ok;
            s.done = true;
            s.fail = !ok;
            s.el.classList.remove('running');
            s.el.classList.add(ok ? 'done' : 'fail');
            s.el.querySelector('.subagent-ico').textContent = ok ? '✓' : '✕';
            const secs = ((obj.ms || 0) / 1000).toFixed(1) + 's';
            s.el.querySelector('.subagent-time').textContent = secs;
            s.el.querySelector('.subagent-step').textContent = ok
              ? ('完成 · ' + secs + ' · ' + (obj.rounds || 0) + ' 轮 · '
                 + (obj.tools || 0) + ' 次工具 · ' + (obj.chars || 0) + ' 字')
              : (obj.error || '失败');
            // 展开后的指标栏：只放这一行真正有的数，不补 0 占位
            const mt = [['轮次', obj.rounds || 0], ['工具', obj.tools || 0], ['字数', obj.chars || 0]];
            if (obj.tokens) mt.push(['token', obj.tokens]);
            if (obj.evidence != null) mt.push(['证据分', obj.evidence]);
            if (obj.missing) mt.push(['缺失引用', obj.missing]);
            s.el.querySelector('.subagent-metrics').innerHTML = mt.map((x) =>
              '<span class="subagent-metric"><b>' + escapeHtml(String(x[1])) + '</b>'
              + escapeHtml(String(x[0])) + '</span>').join('');
            const res = s.el.querySelector('.subagent-result');
            res.textContent = ok ? String(obj.preview || '') : String(obj.error || '');
            subagentSummary(s.group);
          }
        } else if (obj.type === 'subagent_all') {
          const box = subagentBoxes[SUB_GROUP(obj.group)];
          if (box) {
            const title = box.querySelector('.subagent-title');
            if (title) title.textContent = SUB_GROUP(obj.group) + ' · ' + (obj.n || 0) + ' 个';
            const sum = box.querySelector('.subagent-sum');
            if (sum) {
              sum.textContent = '完成 ' + (obj.ok != null ? obj.ok : 0) + '/'
                + (obj.n || 0) + ' · ' + (((obj.ms || 0) / 1000).toFixed(1)) + 's'
                + (obj.tokens ? ' · ' + obj.tokens + ' token' : '')
                + (obj.accept === false ? ' · 验收未过' : '');
            }
            box.classList.add('all-done');
          }
        } else if (obj.type === 'auto_continue') {
          // 自动续跑：在过程流里留一条轻提示，让用户知道不是卡住了，是它自己在往下做
          if (typeof gmObsLog === 'function') {
            gmObsLog('auto_continue', { n: obj.n, limit: obj.limit, why: obj.why || '' });
          }
          const tip = document.createElement('div');
          tip.className = 'auto-continue';
          tip.textContent = '自动续跑 ' + obj.n + '/' + (obj.limit < 0 ? '∞' : obj.limit)
            + (obj.why ? ' · ' + obj.why : '');
          sealAnswerSegment();
          ensureFlow().appendChild(tip);
          followProcessStep(tip);
        } else if (obj.type === 'reasoning') {
          retryWait = null;
          setAva('thinking');
          // 思考又来了：收口前面的正文段（留在折叠外），思考进过程折叠
          sealAnswerSegment();
          if (!thinkBox) {
            thinkBox = buildThinkBlock('', false);
            thinkBox._step = row._toolStep || 1;
            thinkBox._label.textContent = '步骤 ' + thinkBox._step + ' · 思考中…';
            ensureFlow().appendChild(thinkBox);
            stampProc(thinkBox, '.think-head');
          }
          appendThink(obj.text);
          liveReasoning(live, obj.text, reasoningRetry);
          reasoningRetry = false;
          refreshThinkLabel(thinkBox, false);   // 标题 / 状态条显示「最近完成段落」的首行
          phase = 'output';          // 思考内容在流，不再需要秒数
          followProcessStep(thinkBox);
        } else if (obj.type === 'base') {
          // 接管续写任务时的补帧：续写起点正文（上一轮已写好的部分）先摆出来，
          // 否则新行只显示本次新增的段落，看起来像「上一轮输出丢了」
          const bt = String(obj.text || '');
          if (!acc && bt) {
            acc = bt;
            segStart = acc.length;       // 续写起点是上一轮已写好的部分，直接从它之后继续
            row._raw = bt;
            revealPos = acc.length;      // 续写起点整段直接可见，不做逐字动画
            liveText(live, bt);
            pushText(bt);
            if (typeof window.clearProcHold === 'function') window.clearProcHold();
            scrollToBottom();
          }
        } else if (obj.type === 'delta') {
          retryWait = null;
          setAva('writing');
          if (thinkBox) closeThink('步骤 ' + (thinkBox._step || 1) + ' · 已思考');
          dropEmptyProcessFlow();
          setLive('正在输出');
          setLiveSec('');
          phase = 'output';
          acc += obj.text;
          liveText(live, obj.text);
          pushText(obj.text);
          // 正文开始输出：退出「过程目标聚焦」，恢复贴底跟随。
          if (typeof window.clearProcHold === 'function') window.clearProcHold();
          scrollToBottom();
        } else if (obj.type === 'replace') {
          // 已经收到过 error 时不接受替换：否则真正的报错会被收尾文案盖掉
          const _rt = String(obj.text || '');
          if (!sawError && (_rt.trim() || !acc.trim())) serverFinalText = _rt;
        } else if (obj.type === 'warn') {
          // 系统提醒（截断 / 超窗 / 压缩）：独立成条，不再拼进正文。
          // 以前 acc += message，用户看到的是「AI 突然说了句系统提示」，正文也被污染。
          // 同一次回答内同一个 key / 同一段文案只保留一条（原位更新），避免流式轮次反复提示堆叠。
          const noteMsg = String(obj.message || '');
          const noteKey = String(obj.key || '');
          const notes = (row._warnNotes = row._warnNotes || []);
          let note = notes.find((n) => (noteKey && n.dataset && n.dataset.warnKey === noteKey)
            || (!noteKey && n.textContent === noteMsg));
          if (note) {
            if (noteKey && note.dataset) note.dataset.warnKey = noteKey;
            note.textContent = noteMsg;
          } else {
            note = document.createElement('div');
            note.className = 'msg-warn';
            if (noteKey) note.dataset.warnKey = noteKey;
            note.textContent = noteMsg;
            notes.push(note);
            row._wrap.appendChild(note);
          }
          keepLiveLast();               // 状态条常驻在正文下方
          scrollToBottom();
        } else if (obj.type === 'rewind') {
          // 整步重试：把本次失败尝试已经流出来的正文从界面与 acc 里回滚。
          // 只回滚「本次尝试」的字符数，前面成功轮次的内容保留。
          const n = Math.max(0, parseInt(obj.chars, 10) || 0);
          if (typeof gmObsLog === 'function') gmObsLog('rewind', { chars: n, why: obj.why || '' });
          if (n > 0 && acc) {
            acc = acc.slice(0, Math.max(0, acc.length - n));
            if (segStart > acc.length) segStart = acc.length;
            // 只重绘「当前正文段」：segStart 之前的正文已经收口，不回滚重绘。
            revealPos = Math.min(Math.max(revealPos, segStart), acc.length);
            liveTrim(live, n);
            serverFinalText = null;
            if (liveEnabled && liveBox) {
              liveRendered = segStart;
              liveBox.innerHTML = '';
              tailBox.innerHTML = '';
              paintLive();
            } else if (textNode) {
              textNode.data = acc;
            }
          }
        } else if (obj.type === 'retry') {
          // 重试不清空：上一次尝试的思考折叠成「上次尝试（上游中断）」留在过程里，
          // 新一次尝试另起一个思考块（下一条 reasoning 会创建）。
          if (typeof gmObsLog === 'function') {
            gmObsLog('retry', {
              state: obj.state, n: obj.n, total: obj.total, limit: obj.limit,
              mode: obj.mode, why: obj.why || '', delay_ms: obj.delay_ms,
            });
          }
          clearToolPending();
          flushThink();
          if (thinkBox) {
            const text = thinkBox._body.textContent || '';
            if (!text.trim()) {
              thinkBox.remove();
            } else {
              foldTransition(thinkBox, thinkBox._body, false, {
                cls: 'open', positive: true, ms: 180,
              });
              const head = thinkLineSummary(text, true);
              thinkBox._hasSummary = !!head;
              thinkBox._label.textContent = '上次尝试（上游中断）'
                + (head ? ' · ' + head : '');
            }
            thinkBox = null;
          }
          reasoningRetry = true;
          setAva('concerned');
          phase = 'think';
          phaseAt = Date.now();
          const mode = String(obj.mode || 'normal');
          const waitMs = Math.max(0, Number(obj.delay_ms) || 0);
          retryWait = waitMs ? { until: Date.now() + waitMs } : null;
          showRetryNote(obj);
          const why = obj.why ? '上游中断（' + obj.why + '）' : '上游中断';
          const times = mode === 'always'
            ? ('第 ' + (obj.n || 1) + ' 次')
            : ((obj.n || 1) + '/' + (obj.limit || 1));
          setLive(why + '，正在重试', times);
          setLiveSec(waitMs ? ('等待 ' + Math.ceil(waitMs / 1000) + 's') : '');
          lastContentAt = Date.now();
          contentStaleShown = false;
        } else if (obj.type === 'model_wait') {
          // 请求已发出、还没拿到响应头：这段时间只有心跳，必须明确说在等什么
          setAva('thinking');
          phase = 'think';
          phaseAt = Date.now();
          setLive('等待上游响应…');
          setLiveSec(obj.timeout ? ('最长 ' + obj.timeout + 's') : '');
          lastContentAt = Date.now();
          contentStaleShown = false;
        } else if (obj.type === 'model_ready') {
          clearRetryNote();
          setLive('上游已响应，正在生成…');
          setLiveSec('');
          lastContentAt = Date.now();
          contentStaleShown = false;
        } else if (obj.type === 'end_reason') {
          // 结束原因：不拼进正文，收尾时单独渲染成一条提示（带「继续输出 / 重试」）
          endReason = obj.reason || null;
          const rk = String((obj.reason && obj.reason.kind) || '');
          if (rk === 'network' || rk === 'server' || rk === 'error' || rk === 'billing') {
            setAva('concerned');
          } else if (rk === 'stopped' || rk === 'done') {
            setAva('resting');
          }
        } else if (obj.type === 'error') {
          setAva('concerned');
          clearRetryNote();
          clearToolPending();
          compressPendingClear(sid);
          clearAskState();
          phase = 'idle';
          sawError = true;
          // 错误只放在实时状态条与「结束原因」里，不进正文：
          // 重试成功时正文保持干净；整轮真失败时由收尾逻辑补回（见 finally）。
          lastErrText = String(obj.message || '');
          setLive(lastErrText);
          scrollToBottom();
        } else if (obj.type === 'approval') {
          // 写入审批：后端已挂起工具调用，等这里点「允许 / 拒绝」
          setAva('resting');
          if (typeof buildApprovalCard === 'function') {
            // 把流所属会话带给卡片：用户切走后再点审批，也不会用错 session
            const card = buildApprovalCard(Object.assign({}, obj, { sid: sid }));
            // 审批卡是交互卡：置顶在 Run Header 上方并保持展开，绝不折叠进过程。
            if (obj.aid) card.dataset.pendingApproval = String(obj.aid);
            if (typeof pinInteractionCard === 'function') {
              pinInteractionCard(row._wrap, card);
            } else {
              row._wrap.insertBefore(card, row._wrap.firstChild || null);
            }
            followProcessStep(card);
          }
          setLive('等待你确认');
          setLiveSec('');
          keepLiveLast();
          waitingApproval = true;
          phase = 'idle';              // 等用户点「允许 / 拒绝」
          scrollToBottom();
        } else if (obj.type === 'workflow') {
          // 工作流：节点状态 + 暂停 / 继续 / 取消（卡片由 chat.js 负责）
          if (typeof workflowRender === 'function') workflowRender(row, obj);
          scrollToBottom();
        } else if (obj.type === 'plan') {
          // 执行计划：模型通过 update_plan / plan_patch 维护，独立成一张清单卡
          livePlan(live, obj.plan || obj);
          if (typeof planRender === 'function') planRender(row, obj);
          scrollToBottom();
        } else if (obj.type === 'plan_review') {
          setAva('resting');             // 等用户拍板：先安静下来，不催
          // 计划审批：后端已挂起，等这里点「批准并执行 / 按意见重排」
          if (typeof planReviewRender === 'function') planReviewRender(row, obj);
          setLive('计划待你批准');
          setLiveSec('');
          keepLiveLast();
          waitingApproval = true;
          phase = 'idle';
          scrollToBottom();
        } else if (obj.type === 'plan_review_done') {
          if (typeof planReviewDone === 'function') planReviewDone(row, obj);
          scrollToBottom();
        } else if (obj.type === 'acceptance_review') {
          // 验收子代理的判定卡（独立 AI 打分 + 证据 + 差距）
          if (typeof acceptanceReviewRender === 'function') {
            acceptanceReviewRender(row, obj.report || {});
          }
          scrollToBottom();
        } else if (obj.type === 'acceptance_challenge') {
          // 主模型申诉 → 验收代理裁决（接受降级 / 拒绝则交用户裁决）
          if (typeof acceptanceChallengeRender === 'function') acceptanceChallengeRender(row, obj);
          scrollToBottom();
        } else if (obj.type === 'plan_revised') {
          // 计划完成判据中途修订：原值 → 新值 + 原因
          if (typeof planRevisedRender === 'function') planRevisedRender(row, obj);
          scrollToBottom();
        } else if (obj.type === 'review_tool') {
          // 验收代理正在做核对（读文件 / 跑命令），只是状态提示
          setLive('验收代理正在核对 · ' + String(obj.name || '工具'));
          setLiveSec('');
          scrollToBottom();
        } else if (obj.type === 'tool_stream') {
          // finish 只是收尾声明，不产生工具卡；别为它建空的过程折叠（复核卡会单独出现）
          if (isFinishTool(obj.name)) {
            setAva('writing');
            setLive('正在收尾');
            setLiveSec('');
            scrollToBottom();
            return;
          }
          // 原生工具调用参数正在生成：整轮结束前先把名字 / 大小显示出来。
          // 否则界面只有「思考中」或「尚未产出」，用户不知道它在写工具参数。
          setAva('working');
          beginProcessPhase(obj.name);        // 正文段收口，过程卡另起一组
          if (!toolPending) {
            toolPending = document.createElement('div');
            toolPending.className = 'tool-pending';
            ensureFlow().appendChild(toolPending);
          }
          const name = obj.name || '工具';
          const many = (obj.calls || 0) > 1 ? ' · ' + obj.calls + ' 个调用' : '';
          toolPending.textContent = '正在生成 ' + name + ' 参数 · '
            + fmtBytes(obj.bytes) + many;
          setLive('正在生成工具调用 ' + name, fmtBytes(obj.bytes));
          setLiveSec('');
          phase = 'toolgen';
          followProcessStep(toolPending);
        } else if (obj.type === 'script_log') {
          // Code Mode 脚本的实时日志：只更新状态条，不写进正文
          setLive('脚本运行中', String(obj.text || '').slice(0, 60));
        } else if (obj.type === 'tool') {
          if (isFinishTool(obj.name)) return;
          setAva('working');
          beginProcessPhase(obj.name);        // 兜底：没有 tool_stream 的供应商在这里收口
          clearToolPending();
          // Skill：和审批卡 / 工具卡一样放进过程折叠，能看出是哪一步读取的 Skill。
          // live 数据仍记一条，切会话 / 刷新重建时由 buildBlocksView 还原。
          if (isSkillTool(obj.name) && isCur() && typeof buildSkillCard === 'function') {
            const sk = buildSkillCard(obj.name, obj.args);
            ensureFlow().appendChild(sk);
            stampProc(sk, '.skcard-head');
            followProcessStep(sk);
            if (typeof updateFlowMeta === 'function') updateFlowMeta(row);
            const sq = (row._skillQueue = row._skillQueue || {});
            (sq[obj.name] = sq[obj.name] || []).push(sk);
            const _li = liveTool(live, obj.name, obj.args);
            (liveToolQ[obj.name] = liveToolQ[obj.name] || []).push(_li);
            setLive('使用 Skill · ' + (skillArgName(obj.args) || '读取中'));
            setLiveSec('');
            scrollToBottom();
            return;
          }
          // 普通对话走过程流：模型没先思考就直接调工具时，也要先建时间线，
          // 不能再退回末尾的 tool-list / 工具组。
          ensureFlow();
          const _li = liveTool(live, obj.name, obj.args);
          (liveToolQ[obj.name] = liveToolQ[obj.name] || []).push(_li);
          const card = buildToolCard(obj.name, obj.args, true);
          const g = toolGroup(row);        // 归进「步骤组」，标题实时更新
          // 新步骤自动展开：上一步收起的组如果又被复用，先展开再放卡片；
          // 用户手动收起过的组不抢开。
          if (g.el.classList.contains('collapsed') && !g.userToggled) setToolGroupOpen(g, true, false);
          g.body.appendChild(card);
          stampProc(card, '.tool-head');
          g.pending++;
          // 记下当前步骤，组头显示「正在修改 xxx」而不是笼统的「运行中…」
          g.current = { name: obj.name, arg: (typeof toolArgText === 'function'
                              ? toolArgText(obj.name, obj.args) : '') };
          toolGroupTitle(g);
          markProcessStep(card);           // 当前步骤高亮（并行时多张同时亮）
          row._toolQueue = row._toolQueue || {};
          (row._toolQueue[obj.name] = row._toolQueue[obj.name] || []).push(card);
          const _lact = (typeof toolArgText === 'function')
            ? toolArgText(obj.name, obj.args) : '';
          setLive('调用 ' + obj.name + (_lact ? ' · ' + _lact : ''));
          setLiveSec('');
          phase = 'tool';              // 工具执行期间只有这一步在跑，标题里显示已用秒数
          phaseAt = Date.now();
          followProcessStep(card);    // 只把新步骤带进视野，不强行贴整条消息底部
        } else if (obj.type === 'tool_output') {
          // 命令执行中的增量输出：找当前还在跑的那张卡（同名按队列取最早的）
          const q = row._toolQueue && row._toolQueue[obj.name];
          const card = q && q.length ? q[0] : null;
          if (card && typeof appendToolOutput === 'function') appendToolOutput(card, obj.text);
        } else if (obj.type === 'tool_done') {
          if (isFinishTool(obj.name)) return;
          setAva('thinking');           // 工具落定：等模型继续想 / 写
          const _sq = row._skillQueue && row._skillQueue[obj.name];
          if (_sq && _sq.length && typeof finishSkillCard === 'function') {
            finishSkillCard(_sq.shift(), obj);
            const _si = liveToolQ[obj.name];
            if (_si && _si.length) liveToolDone(live, _si.shift(), obj);
            auditLiveStructure();
            scrollToBottom();
            return;
          }
          const _lq = liveToolQ[obj.name];
          liveToolDone(live, _lq && _lq.length ? _lq.shift() : -1, obj);
          const q = row._toolQueue && row._toolQueue[obj.name];
          const card = q && q.length ? q.shift() : null;
          if (card) finishToolCard(card, obj);
          // 智能体打开预览：工具结果里带 GM_PREVIEW_URL 时，直接弹出 IDE 预览面板
          if (isCur() && typeof idePreviewOpenProxy === 'function') {
            const m = /GM_PREVIEW_URL:(\S+)/.exec(String(obj.result || ''));
            if (m) idePreviewOpenProxy(m[1]);
          }
          if (row._toolGroup) {              // 只有普通对话会建这个组
            const g = row._toolGroup;
            g.pending = Math.max(0, g.pending - 1);
            g.done++;
            g.ms += parseInt(obj.ms, 10) || 0;
            g.kinds[obj.name] = (g.kinds[obj.name] || 0) + 1;
            if (obj.ok === false) g.failed++;
            if (obj.write) row._wroteTurn = true;      // 供「回滚本轮」按钮判断
            toolGroupTitle(g);
            // 这一组跑完后不再定时自动收起：以前 1200ms 后收起，用户常遇到
            // 「读着读着内容自己消失」。现在只在这一步结束（下一条 step）或整轮结束时收起。
          }
          // 同一批还有工具在跑就继续计时；全跑完则回到「等模型」
          setLive((row._toolGroup && row._toolGroup.pending > 0) ? '并行执行中' : '继续思考');
          phase = (row._toolGroup && row._toolGroup.pending > 0) ? 'tool' : 'think';
          phaseAt = Date.now();
          // tool_done 事件本身不带 args：用建卡时记下的参数补上，
          // 否则 ideOnToolDone 取不到路径，边改边显示的改动卡 / 文件树高亮 / 审阅队列都不会出现。
          ideOnToolDone(card && card._toolArgs ? Object.assign({}, obj, { args: card._toolArgs }) : obj, row, sid);
          if (!card) scrollToBottom();
          else followProcessStep(card);
          auditLiveStructure();           // 工具落定后对一次账：正文段不能被工具卡挤坏
        } else if (obj.type === 'diagram') {
          // archify 产物：对话内嵌一张可交互图卡（URL 免鉴权、仅本机可访问）
          const item = obj.item || {};
          if (item.url && row._wrap && typeof buildDiagramCard === 'function') {
            let dup = false;
            row._wrap.querySelectorAll('.diagram-card').forEach((n) => {
              if (n.dataset.url === item.url) dup = true;
            });
            if (!dup) {
              const card = buildDiagramCard(item);
              card.dataset.url = item.url;
              row._wrap.appendChild(card);
              scrollToBottom();
            }
          }
        } else if (obj.type === 'ask') {
          setAva('resting');             // 等用户回答：安静地等，不催
          if (!askedNotified && chatWindowAway()) {
            askedNotified = true;
            const qs = obj.questions || [];
            const event = qs.length > 1
              ? qs.length + ' 个问题等你回答' : '等你回答';
            // 标题统一成「会话名 · 事件」：同时有好几个后台会话时能一眼分辨来源
            const title = (typeof notifyTitle === 'function' && typeof sessionLabel === 'function')
              ? notifyTitle(sessionLabel(sid), event) : ('AI · ' + event);
            const body = String((qs[0] || {}).question || '');
            // 提问通知走统一入口（按会话 5 秒去重）：同一提问还会从会话待办 /
            // 断线快照两个入口到达，各自的 key 不同，只有这里能拦住重复。
            if (typeof notifyAskOnce === 'function') {
              notifyAskOnce(sid, title, body);
            } else if (typeof notifyOnce === 'function') {
              notifyOnce(obj.qid ? 'ask:' + obj.qid : '', title, body, 'ask', { sessionId: sid });
            } else if (typeof showSystemNotify === 'function') {
              showSystemNotify(title, body, 'ask', { sessionId: sid });
            }
          }
          const askMeta = obj.expires_in
            ? { expiresAt: Date.now() + Math.max(1, Number(obj.expires_in) || 0) * 1000 }
            : {};
          liveAsk(live, liveTool(live, 'ask_user', {}), obj.questions, obj.qid);
          const askCard = buildAskGroup(obj.questions, obj.qid, askMeta);
          // 统一登记：同一 qid 若已由待处理快照画过，这里接管并移除旧实例，
          // 避免「实时卡 + 快照卡」同时在界面上。
          if (typeof mountAskCard === 'function') mountAskCard(askCard, obj.qid);
          else if (obj.qid) askCard.dataset.pendingAsk = String(obj.qid);
          splitAtAsk(askCard);      // 卡片留在提问发生的那个位置
          setAskState('waiting');
          setLive('模型正在等待你的回答');
          setLiveSec('');
          keepLiveLast();
          phase = 'idle';              // 在等用户回答，不该继续显示「思考中 120s」
          scrollToBottom();
          if (askCard && askCard.addEventListener) {
            // 用户在卡片上提交回答 / 让 AI 自行决定：从「等用户」切到「等模型继续」
            askCard.addEventListener('gm-ask-answered', (e) => {
              const kind = String((e && e.detail && e.detail.kind) || 'answer');
              setAskState('model', kind === 'dismiss' ? 'dismiss' : 'answer');
              phase = 'think';
              phaseAt = Date.now();
              lastContentAt = Date.now();
              contentStaleShown = false;
              waitingApproval = false;
              setAva('thinking');
              setLive(askModelCopy());
              setLiveSec('');
              keepLiveLast();
              scrollToBottom();
            });
            // 卡片倒计时 / 服务端不再等待：提示已超时，但不得误报模型未产出
            askCard.addEventListener('gm-ask-expired', () => {
              if (askState !== 'waiting') return;
              setAskState('model', 'expired');
              phase = 'think';
              phaseAt = Date.now();
              lastContentAt = Date.now();
              contentStaleShown = false;
              waitingApproval = false;
              setAva('thinking');
              setLive(askModelCopy());
              setLiveSec('');
              keepLiveLast();
              scrollToBottom();
            });
          }
        } else if (obj.type === 'mem_write') {
          memNote = obj.memory;
        } else if (obj.type === 'context') {
          renderContextBar(obj.context);
        } else if (obj.type === 'compressing') {
          compressPending(sid);
        } else if (obj.session_patch || obj.sessions) {
          // done 带增量摘要时只更新这一条，避免整份 sessions 重新解析 / 分配。
          let patched = false;
          if (obj.session_patch) {
            let msg = null;
            if (obj.message) {
              msg = Object.assign({}, obj.message);
              if (Array.isArray(obj.blocks)) msg.blocks = obj.blocks;
              if (Array.isArray(obj.tools)) msg.tools = obj.tools;
              if (obj.timing) msg.timing = obj.timing;
              if (obj.done_at) msg.done_at = obj.done_at;
            }
            patched = applySessionPatch(obj.session_patch, msg);
          }
          if (!patched && obj.sessions) applySessionsPayload(obj.sessions);
          if (obj.type === 'done') {
            setAva(obj.stopped ? 'resting' : 'pleased', { stopped: !!obj.stopped });
            clearRetryNote();
            // 本轮结束（含停止 / 取消）：仍挂在界面上的“等待中”提问卡已经没有后端在等了
            if (typeof expirePendingAskCards === 'function' && String(sid) === String(state.sessions.current || '')) {
              expirePendingAskCards(obj.stopped
                ? '本轮已停止，这张卡已失效；需要时请重新向 AI 提问。'
                : '本轮已结束，这张卡已失效；需要时请重新向 AI 提问。');
            }
            srAnnounce(obj.stopped ? '已停止' : '回答完成', true);
            gotDone = true;
            if (typeof obj.msg_idx === 'number') doneMsgIdx = obj.msg_idx;
            row._doneAt = obj.done_at || row._doneAt;
            const timingNow = obj.timing || row._timing || null;
            // 没有 usage（例如本轮没产出 token）时也要显示「完成耗时」：只建一行即可
            if (!row._usageEl && (row._usageData || (timingNow && Number(timingNow.total_ms) > 0))) {
              row._usageEl = (typeof ensureUsageEl === 'function') ? ensureUsageEl(row) : null;
              if (!row._usageEl) {
                row._usageEl = document.createElement('div');
                row._usageEl.className = 'usage-line';
              }
              if (!row._usageEl.parentNode) row._wrap.appendChild(row._usageEl);
            }
            if (row._usageEl && (row._usageData || timingNow)) {
              // 输出完成时间 + 完成耗时挂在缓存命中后面：排查「这轮什么时候结束 / 花了多久」
              setUsage(row._usageEl, row._usageData || null, row._doneAt,
                       usageCalls({ timing: timingNow || {} }), timingNow, (endReason && endReason.kind) || '');
            }
            clearToolPending();
            phase = 'idle';
            doneBlocks = Array.isArray(obj.blocks) ? obj.blocks : null;
            doneTiming = obj.timing || null;
            doneTools = Array.isArray(obj.tools) ? obj.tools : null;
            doneRunMeta = (obj.run_meta && typeof obj.run_meta === 'object')
              ? obj.run_meta
              : ((obj.message && obj.message.run_meta) || row._runMeta || null);
            row._runMeta = doneRunMeta || row._runMeta || null;
            if (Array.isArray(doneTools)) row._tools = doneTools;
            row._streamDone = true;
            if (thinkBox) closeThink();          // 最后一个思考块落定，标题换成摘要
            foldLiveProcess();                   // 整个过程折成「过程 · 工作 X 秒」
            if (typeof applyRunEnvelope === 'function') {
              try { applyRunEnvelope(row, row._plan || null, doneRunMeta); } catch (e) { /* 运行头增强失败不影响收尾 */ }
            }
            // 本轮查到的文件 / 代码引用：自动检索的放在回答下方；
            // 显式引用已经在用户气泡上，这里用服务端解析结果校正一次（刷新前后一致）。
            if (typeof setUserRefs === 'function') {
              const prev = row.previousElementSibling;
              if (prev && prev.classList && prev.classList.contains('user')) {
                setUserRefs(prev, (obj.references || []).filter((r) => r && !r.auto));
              }
            }
            if (obj.references && obj.references.length && typeof buildReferencesBlock === 'function' && !row._refsBlock) {
              const autoRefs = obj.references.filter((r) => r && r.auto);
              if (autoRefs.length) {
                row._refsBlock = buildReferencesBlock(autoRefs);
                row._wrap.appendChild(row._refsBlock);
              }
            }
            // 本轮结束：把工具轨迹折成一行摘要（用户手动展开过则保持展开）
            if (row._toolGroup) autoCollapseToolGroup(row._toolGroup);
            if (typeof planAutoCollapse === 'function') planAutoCollapse(row);
            // 变更审阅：把本轮写过的文件一次性交给用户确认（撤销 / 保留）
            if (typeof ideReviewEndTurn === 'function') ideReviewEndTurn(row, false, sid);
          }
          renderSessions();
          if (obj.context && isCur()) renderContextBar(obj.context);
        }
    });
  } catch (e) {
    if (localAborted || (e && e.name === 'AbortError')) {
      // 本端主动断开（停止超时 / 15s 无事件）：不是请求失败，不要往正文里塞错误文案。
      streamError = null;
      console.warn('[stream] 已断开本地流 sid=' + sid
        + (stRef && stRef.hardStop ? '（停止超时兜底）' : '（连接无响应）'));
    } else if (busyRejected) {
      // 409：这条请求后端根本没接收，正文不该出现「请求失败」占位。
      streamError = null;
    } else if (attach && e && e.__attachGone) {
      // 接管时任务已经收尾：不写错误文案，直接拉状态对齐
      attachGone = true;
      streamError = null;
    } else {
      streamError = e;
      const netMsg = String((e && (e.message || e.name)) || e || '');
      const netDrop = /Failed to fetch|NetworkError|Load failed|network error|ERR_CONNECTION|ECONN|ENOTFOUND|ETIMEDOUT|socket hang up/i.test(netMsg);
      if (!httpRejected && netDrop) clientDisconnected = true;
      else acc += (acc ? '\n\n' : '') + '请求失败：' + e;
    }
  } finally {
    if (stRef && stRef.stopTimer) { clearTimeout(stRef.stopTimer); stRef.stopTimer = 0; }
    if (subagentTimer) { clearInterval(subagentTimer); subagentTimer = 0; }
    if (srTimer) { clearTimeout(srTimer); srTimer = 0; }
    stopWaiter();
    setSendBusy(false);              // 任何异常路径都别把发送按钮留在转圈态
    if (paintTimer) { clearTimeout(paintTimer); paintTimer = 0; }
    flushReveal();                   // 收尾前把还没「写」出来的字一次补齐，避免结尾缺字
    if (c && c.classList) c.classList.remove('streaming');
    const stopped = !!(stRef && stRef.stopping);
    clearAnswerPlaceholder();
    if (typing.parentNode) typing.remove();
    const tip = c.querySelector('.recognize-tip');
    if (tip) tip.remove();
    cur.remove();
    (row._secs || [c]).forEach((n) => { n.style.whiteSpace = ''; });
    clearToolPending();
    if (thinkBox) closeThink();
    if (!gotDone) foldLiveProcess();     // 流异常没收到 done 时也要收尾
    if (flow) {
      // 收尾时把还开着的思考块统一折起；只替换默认标题，别误伤思考摘要
      flow.querySelectorAll('.think').forEach((b) => {
        foldTransition(b, b.querySelector('.think-body'), false, {
          cls: 'open', positive: true, ms: 180,
        });
        const lb = b.querySelector('.think-label');
        if (lb && (/^步骤 \d+ · 思考中…$/.test(lb.textContent) || lb.textContent === '深度思考中…')) {
          lb.textContent = lb.textContent.replace('思考中…', '已思考');
        }
      });
    }
    // 整轮只拿到错误、没有任何正文：把最后一条错误补进正文，避免空气泡。
    // 重试成功时 acc 已有正文，这里不会触发，中途那条错误就不会残留成独立段落。
    if (!String(acc || '').trim() && !String(serverFinalText || '').trim() && lastErrText) acc = lastErrText;
    const shown = serverFinalText != null ? serverFinalText : acc;
    // 后台会话在 slim 数据里没有 messages，不能拿它算下标 / 建操作条
    const bg = !isCur();
    const mine = state.sessions.sessions.find((x) => x.id === sid) || null;
    const keepSeed = !shown.trim() && !!attachSeed && !gotDone && !serverFinalText;
    const recovering = clientDisconnected && !gotDone && !httpRejected && !busyRejected && !attachGone && !stopped;
    if (recovering && !bg) showReconnectNote();
    let idx;
    // 只有真正落库的消息才能写 data-idx：续写复用旧行时保留原下标；
    // 未收到 done 的断流/失败行没有落库下标（以前用本地 messages.length-1 会撞上
    // 已有的用户消息 / 上一条消息，随后重建时被当成正式消息复用，导致消息被覆盖）。
    const keepResumeIdx = (!bg && resume && resume.row && row && row.dataset
      && row.dataset.idx !== undefined && row.dataset.idx !== '')
      ? Number(row.dataset.idx) : undefined;
    const persistedIdx = () => {
      if (bg) return undefined;
      if (typeof doneMsgIdx === 'number' && Number.isFinite(doneMsgIdx)) return doneMsgIdx;
      if (gotDone && mine && Array.isArray(mine.messages) && mine.messages.length) return mine.messages.length - 1;
      return keepResumeIdx;
    };
    if (shown.trim()) {
      row._raw = shown;
      // 重排 markdown 会改变高度，先记住「用户是否还在跟随」（不是当前位置是否贴底）
      const wasAtBottom = !bg && _followBottom;
      // V3：流结束时按服务端落库的 blocks 重排一次——思考 / 工具进过程折叠，
      // 正文按段落 + 提问卡按真实位置排开。后台会话不重绘。
      const rebuild = !bg && doneBlocks && doneBlocks.length;
      // P2：落库 blocks 与实时文本段一一对应时原地收尾——保留正文容器身份、不搬移 DOM。
      const inPlaceFinalize = () => {
        if (!rebuild || bg || serverFinalText != null) return false;
        if (!row || !row._wrap) return false;
        if (Array.isArray(row._asks) && row._asks.length) return false;
        const blocksWithIdx = [];
        (doneBlocks || []).forEach((b, bi) => {
          if (b && b.kind === 'text' && String(b.text || '').trim()) blocksWithIdx.push({ b, bi });
        });
        if (!blocksWithIdx.length) return false;
        const liveNodes = (row._secs || []).filter((n) => n && n.isConnected && n.classList
          && n.classList.contains('content') && String(n.textContent || '').trim());
        if (liveNodes.length !== blocksWithIdx.length) return false;
        let answerCount = 0;
        for (let i = 0; i < blocksWithIdx.length; i += 1) {
          const item = blocksWithIdx[i];
          const b = item.b;
          const node = liveNodes[i];
          const trusted = typeof blockRoleTrusted === 'function' && blockRoleTrusted(b);
          let narration;
          if (trusted) narration = String(b.role || '') === 'narration';
          else if (String(b.role || '') === 'answer') narration = false;
          else if (Number(b.rv) >= 2 && String(b.role || '') === 'narration') narration = true;
          else narration = typeof textIsNarration === 'function' && textIsNarration(doneBlocks, item.bi, doneTools || []);
          if (!narration) {
            answerCount += 1;
            node.className = 'content';
            delete node.dataset.procNote;
            delete node.dataset.meta;
            continue;
          }
          if (typeof renderProcNoteNode === 'function') {
            renderProcNoteNode(node, b.text, b.ts, {
              conclusion: false, meta: typeof blockMetaOpen === 'function' && blockMetaOpen(b.text),
            });
          }
        }
        if (!answerCount) return false;
        const answers = liveNodes.filter((n) => !n.classList.contains('proc-text'));
        row._secs = answers.length ? answers : liveNodes;
        row._content = row._secs[row._secs.length - 1] || c;
        c = row._content;
        // 原地收尾同样要补历史路径里的答案增强：目录 / 前导隐藏（否则首屏与刷新后不一致）
        if (typeof enhanceToc === 'function') {
          (row._secs || []).forEach((n) => { if (n && n.classList && n.classList.contains('content')) { try { enhanceToc(n); } catch (e) { /* 忽略 */ } } });
        }
        if (typeof demoteAnswerPreamble === 'function' && row._content) {
          try { demoteAnswerPreamble(row._content); } catch (e) { /* 忽略 */ }
        }
        row._raw = shown;
        row._tools = Array.isArray(doneTools) ? doneTools : (row._tools || []);
        row._flows = liveFlows;
        const lastFlow = liveFlows && liveFlows.length ? liveFlows[liveFlows.length - 1] : null;
        if (lastFlow) {
          row._flowWrap = lastFlow.wrap;
          row._flow = lastFlow.body;
          row._flowHead = lastFlow.head;
          row._flowLabel = lastFlow.label;
          row._flowMeta = lastFlow.meta;
          row._flowTime = lastFlow.time;
          row._flowCaret = lastFlow.caret;
        }
        row._reviewNodes = [];
        if (Array.isArray(row._acceptanceReports) && row._acceptanceReports.length
            && typeof acceptanceReviewRender === 'function' && lastFlow && !lastFlow.body.querySelector('.review-card')) {
          row._acceptanceReports.forEach((rep) => acceptanceReviewRender(row, rep, true));
        }
        if (typeof applyRunEnvelope === 'function') {
          try { applyRunEnvelope(row, row._plan || null, doneRunMeta); } catch (e) { /* 运行头增强失败不影响收尾 */ }
        }
        row._lastView = { lastFlow: row._flowWrap, flows: liveFlows };
        return true;
      };
      const inPlaceDone = inPlaceFinalize();
      if (inPlaceDone) {
        // 已原地收尾：正文节点与滚动位置保持不变，下面只补收尾区 / 操作条 / 富媒体。
      } else if (rebuild) {
        // 收尾重排：所有过程默认收起；只有用户手动开合过的组才按用户选择还原。
        const alive = liveFlows.filter((rec) => rec.wrap && rec.wrap.isConnected);
        const openMap = alive.map((rec) => (rec.toggled
          ? !rec.wrap.classList.contains('collapsed')
          : false));
        const wasOpen = openMap.length ? openMap[openMap.length - 1] : false;
        const memBase = doneMsgIdx != null ? 'm' + doneMsgIdx
          : (row.dataset.idx != null ? 'm' + row.dataset.idx : '');
        // 重排会换掉整段 DOM：记下视口里第一条过程折叠的位置，重建后补偿滚动，
        // 避免「正在看第 4 条，收尾时页面跳走」。
        const scroller = (typeof chatBox === 'function') ? chatBox() : null;
        let foldAnchor = null;
        if (scroller && !wasAtBottom) {
          const folds = Array.from(row._wrap.querySelectorAll('.process-fold'));
          const vTop = scroller.getBoundingClientRect().top;
          const ai = folds.findIndex((f) => f.getBoundingClientRect().bottom > vTop + 4);
          if (ai >= 0) foldAnchor = { i: ai, top: folds[ai].getBoundingClientRect().top };
        }
        const view = buildBlocksView(doneBlocks, doneTiming, (endReason && endReason.kind) || '',
                                     { tools: doneTools || [], open: wasOpen, openMap: openMap, askReadonly: true,
                                       foldKeyBase: memBase });
        row._lastView = view;
        // 流式期间创建的所有过程组、正文段、提问卡作废，统一按落库的块重排
        liveFlows.forEach((rec) => { if (rec.wrap) rec.wrap.remove(); });
        if (row._flowWrap && row._flowWrap.isConnected) row._flowWrap.remove();
        // 继承计划 / 早期占位留下的 plan-only 折叠不在 liveFlows 里，一并清掉，
        // 否则会和按落库块重建的真实过程折叠同屏重复（假完成卡）。
        row._wrap.querySelectorAll(':scope > .process-fold').forEach((n) => n.remove());
        (row._secs || []).forEach((n) => n.remove());
        (row._asks || []).forEach((n) => n.remove());
        row._secs = [];
        row._asks = [];
        const tail = (row._usageEl && row._usageEl.parentNode === row._wrap)
          ? row._usageEl : null;
        const put = (n) => row._wrap.insertBefore(n, tail);
        view.segments.forEach(put);
        // 交互卡（提问）收尾重排后仍置顶，不随过程折叠收起
        if (Array.isArray(view.asks) && typeof pinInteractionCard === 'function') {
          view.asks.forEach((n) => pinInteractionCard(row._wrap, n));
        }
        if (typeof ensureStepConnectors === 'function') ensureStepConnectors(row._wrap);
        if (foldAnchor) {
          const folds2 = row._wrap.querySelectorAll('.process-fold');
          const el = folds2[foldAnchor.i];
          if (el) scroller.scrollTop += el.getBoundingClientRect().top - foldAnchor.top;
        }
        row._flows = view.flows || [];
        // 只把用户手动开合过的状态写进折叠记忆：默认收起不落记忆，刷新 / 切会话仍保持收起。
        // 记忆键按「重建后的过程组序号」写，不能用流式期间的组数——流式可能一步一组，
        // 历史回显是单条时间线，两者数量对不上会导致刷新后找不到记忆。
        if (alive.some((rec) => rec.toggled) && memBase && view.flows.length && typeof foldMemSet === 'function') {
          foldMemSet(foldMemKey(memBase, view.flows.length - 1), wasOpen);
        }
        const lastFlow = view.flows && view.flows.length
          ? view.flows[view.flows.length - 1] : null;
        row._flowWrap = lastFlow ? lastFlow.wrap : null;
        row._flow = lastFlow ? lastFlow.body : null;
        row._flowHead = lastFlow ? lastFlow.wrap.querySelector('.process-fold-head') : null;
        row._flowLabel = lastFlow ? lastFlow.wrap.querySelector('.process-fold-title') : null;
        row._flowMeta = lastFlow ? lastFlow.wrap.querySelector('.process-fold-meta') : null;
        row._flowTime = null;
        row._flowCaret = lastFlow ? lastFlow.wrap.querySelector('.process-fold-caret') : null;
        row._tools = Array.isArray(doneTools) ? doneTools : (row._tools || []);
        // 验收卡是过程时间线节点：收尾重排会换掉整段 DOM，按原顺序重新挂回新 flow，
        // 且要在 applyRunEnvelope 之前挂好，Header 的阶段 / 复核摘要才能把它统计进去。
        row._reviewNodes = [];
        if (Array.isArray(row._acceptanceReports) && row._acceptanceReports.length
            && typeof acceptanceReviewRender === 'function') {
          row._acceptanceReports.forEach((rep) => acceptanceReviewRender(row, rep, true));
        }
        if (typeof applyRunEnvelope === 'function') {
          try { applyRunEnvelope(row, row._plan || null, doneRunMeta); } catch (e) { /* 运行头增强失败不影响收尾 */ }
        }
        view.parts.forEach((p) => {
          if (p.classList.contains('ask-card')) row._asks.push(p);
          else row._secs.push(p);
        });
        if (row._secs.length) {
          c = row._secs[row._secs.length - 1];
          row._content = c;
        } else {
          // 没有可展示的正文段。若这一轮的正文全是过场旁白（已收进过程折叠），
          // 就在答案区留一个空节点；只有真的没有任何正文块时才退回全文。
          const hadText = (doneBlocks || []).some((x) => x && x.kind === 'text' && String(x.text || '').trim());
          const empty = document.createElement('div');
          empty.className = 'content';
          if (!hadText) {
            empty.innerHTML = safeRenderMarkdown(shown);
            if (typeof enhanceToc === 'function') enhanceToc(empty);
          }
          put(empty);
          c = empty;
          row._content = c;
          row._secs = [empty];
        }
      } else {
        // 没拿到块（断流 / 旧服务端）：正文合并回第一段，避免同一段文字在多段里重复。
        // 流式期间折进过程区的旁白也已经包含在 shown 里，先撤掉，别在正文和过程各显示一遍。
        liveFlows.forEach((rec) => {
          if (!rec.body.childNodes.length) rec.wrap.remove();
        });
        row._flows = [];
        row._flowWrap = null;
        row._flow = null;
        row._flowHead = null;
        row._flowLabel = null;
        row._flowMeta = null;
        row._flowTime = null;
        row._flowCaret = null;
        if ((row._secs || []).length > 1) {
          const first = row._secs[0];
          row._secs.slice(1).forEach((n) => n.remove());
          row._secs = [first];
          first.style.display = '';
          c = first;
          row._content = c;
        }
        c.innerHTML = safeRenderMarkdown(shown);
        if (typeof enhanceToc === 'function') enhanceToc(c);
      }
      // 后台探索批次：回合结束后仍在跑，单独成卡并轮询进度（不放进过程折叠）
      if (typeof appendExploreBatchCards === 'function') {
        appendExploreBatchCards((row._lastView && row._lastView.lastFlow) || row._wrap, doneTools);
      }
      // 图卡按最终顺序重排：清掉流式期间追加的，再统一挂到正文之后
      row._wrap.querySelectorAll('.diagram-card').forEach((n) => n.remove());
      if (typeof appendDiagramCards === 'function') appendDiagramCards(row._wrap, doneTools);
      // 多段正文都要走富媒体增强（公式 / 图表），所以按整条消息扫一遍
      if (window.enhanceRichMedia) window.enhanceRichMedia(row._wrap);
      // 正文里的 [n] 与搜索来源联动（只在有搜索 trace 时装饰）
      if (sourcesBox && typeof decorateCitations === 'function') {
        (row._secs || []).forEach((n) => {
          if (n.classList && n.classList.contains('content')) decorateCitations(n, sourcesBox);
        });
        // 过程旁白（proc-note）可能不在 row._secs 里，引用也要装饰
        row._wrap.querySelectorAll('.content.proc-text').forEach((n) => {
          try { decorateCitations(n, sourcesBox); } catch (e) { /* 忽略 */ }
        });
      }
      idx = persistedIdx();
      if (typeof idx === 'number') row.dataset.idx = idx;
      else if (row.dataset) delete row.dataset.idx;
      if (typeof renderAnswerTldr === 'function') {
        try { renderAnswerTldr(row, doneRunMeta || row._runMeta, endReason || null); } catch (e) { /* 摘要失败不影响正文 */ }
      }
      if (!bg) {
        if (memNote) row._memory = memNote;
        const ev = (typeof ensureRunEvidence === 'function') ? ensureRunEvidence(row) : null;
        if (sourcesBox) {
          if (ev) ev.appendChild(sourcesBox);
          else row._wrap.insertBefore(sourcesBox, row._wrap.firstChild);
        }
        if (row._refsBlock) {
          if (ev) ev.appendChild(row._refsBlock);
          else row._wrap.appendChild(row._refsBlock);
        }
        if (memNote) {
          const chip = buildMemoryChip(memNote, idx);
          if (ev) ev.appendChild(chip);
          else row._wrap.appendChild(chip);
        }
        if (typeof placeRunEvidence === 'function') placeRunEvidence(row);
        row._wrap.appendChild(buildActions(row, () => row._raw, idx, 'ai'));
        refreshKbIfOpen(memNote && memNote.changed);
      }
      if (wasAtBottom) scrollToBottom(true);  // 原本贴底才重新贴底，消除「结尾跳一下」
    } else if ((!keepSeed && !clientDisconnected) && (serverFinalText != null || !flow)) {
      // 服务端校正后正文为空（只吐了裸工具 JSON）时也要清掉流式残留
      c.innerHTML = '<p style="color:var(--text-dim)">（无内容）</p>';
    }
    // 空正文 / 请求失败的中断轮：上面没有建操作条，这里补上。
    // 否则「历史压缩」圆环挂不到这条消息上——表现就是「只有完整输出完才能压缩」。
    if (!bg && !row._wrap.querySelector('.msg-actions')) {
      if (typeof idx !== 'number') idx = persistedIdx();
      if (typeof idx === 'number') row.dataset.idx = idx;
      else if (row.dataset) delete row.dataset.idx;
      row._raw = shown || row._raw || attachSeed || '';
      row._wrap.appendChild(buildActions(row, () => row._raw || '', idx, 'ai'));
    }
    // 系统提醒统一摆到正文之后、操作条之前：收尾重排会把正文段追加到 _wrap 末尾，
    // 流式期间插入的位置会被顶到正文上面。
    if (row._warnNotes && row._warnNotes.length) {
      const anchor = row._wrap.querySelector(
        ':scope > .run-footer, :scope > .msg-actions, :scope > .live-bar, :scope > .end-note, :scope > .usage-line');
      row._warnNotes.forEach((n) => {
        if (anchor) row._wrap.insertBefore(n, anchor); else row._wrap.appendChild(n);
      });
    }
    // 中断原因 / 完成声明统一并入 Run Footer 的结果与待确认区
    if (!bg && endReason && row._wrap) {
      if (typeof applyRunEndReason === 'function') {
        applyRunEndReason(row, endReason, typeof idx === 'number' ? idx : undefined);
      } else if (typeof buildEndNote === 'function') {
        row._wrap.appendChild(buildEndNote(endReason, typeof idx === 'number' ? idx : undefined));
      }
    }
    // 文件改动声明：正文 / 过程折叠 / 操作条都落位之后再摆一次，保持在操作条上方
    if (!bg && typeof ideReviewCardRefresh === 'function') ideReviewCardRefresh();
    if (row._wrap) row._wrap.classList.remove('rf-streaming');
    if (!bg && typeof placeRunEvidence === 'function') placeRunEvidence(row);
    // 停止 / 断流时收不到 done：本轮已经写过的文件也要结算进审阅队列，
    // 否则 pending 留到下一轮，会和同一文件的下一次写入合并成一条（baseToken 串轮）。
    if (!bg && !gotDone && typeof ideReviewEndTurn === 'function') ideReviewEndTurn(row, true, sid);
    // 正常收到 done：内容已经落库，这一行不再是「未落库实时行」。
    // 断流 / 停止时保留 data-live，回放接管会用它清掉半截旧行。
    if (gotDone && row) delete row.dataset.live;
    if (window.__chatReach && typeof window.__chatReach.finish === 'function') {
      try { window.__chatReach.finish(); } catch (e) { /* 忽略 */ }
    }
    // 后台会话：丢掉 live host（结果已落盘，切回去会从消息重建），标未读
    const bgTitle = bg ? ((mine && mine.title) || '新对话') : '';
    unregisterStream(sid, !bg);
    if (bg) {
      state.unread[sid] = true;
      renderSessions();
    }
    // 409（会话已在生成 / 正在压缩）：本条没进后端，本地追加的用户消息是幽灵数据。
    // 撤掉它、把「生成中 + 停止键」恢复出来，再挂 attach 跟到真正那一轮结束。
    if (busyRejected) {
      if (host.parentNode) host.remove();
      unregisterStream(sid, false);
      if (!state.streamingSids) state.streamingSids = {};
      state.streamingSids[String(sid)] = true;
      renderMessages();
      renderSessions();
      refreshStreamingUI();
      toast(busyMessage || '该会话正在生成中，请稍候。', 'error');
      if (isCur()) keepRecovering(sid, new Error('会话正忙'), 24, false).catch(() => {});
      return;
    }
    // 后台提醒：所有终止都提醒，文案写结束原因（手动停止除外）；后台会话无论窗口是否前台都提醒。
    // 断流但任务还在服务端跑 → 不在这里提前报「请求失败」，等 keepRecovering 拿回真正原因再提醒。
    // 已安排恢复 / 接管（含后台会话）时不要立刻报「连接中断」，等恢复循环拿到真正结束原因再提醒
    const deferNotify = !gotDone && !httpRejected;
    if (!deferNotify) {
      notifyChatDone({
        text: shown, error: streamError || (!gotDone ? new Error('连接提前结束') : null), stopped: stopped, reason: endReason,
        title: bgTitle, sessionId: sid, messageIndex: doneMsgIdx,
      });
    }
    scrollToBottom();
    // 收尾时工具组 / 计划卡会接着播折叠动画，富媒体也可能这时才渲染：
    // 仍处于贴底状态就分几拍补到底，避免停在对话中间。
    if (!bg && typeof window.settleChatBottom === 'function') window.settleChatBottom([0, 160, 400, 900, 1800, 3000]);
    // 兜底同步：正常流程 done 事件已带回最新会话。
    // 没收到 done（断网 / 关页面 / 连接被掐）时，任务其实还在服务端跑：
    // 挂到 /api/chat/attach 等它结束再拉一次状态，而不是立刻拉一份还没落库的旧数据。
    // 手动停止后只盯 2 分钟（24 × 5s）：后端若真卡住，不能让它永远显示「生成中」。
    // 被服务端明确拒绝（非 2xx）时没有「后台任务」可等，只做一次状态对齐。
    if (!gotDone && !httpRejected) {
      if (attachGone) {
        // 接管时任务已经结束：只拉一次状态对齐，不进恢复轮询
        waitJobThenRefresh(sid).catch(() => {});
      } else if (bg) {
        // 后台会话断流：不抢当前界面，也不调 resumeLiveOutput（那会切走用户当前会话），
        // 只挂恢复循环跟踪到任务真正结束，并保持侧栏「生成中」状态。
        if (!state.streamingSids) state.streamingSids = {};
        state.streamingSids[String(sid)] = true;
        if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
        keepRecovering(sid, streamError || new Error('连接提前结束'), stopped ? 24 : 120, stopped).catch(() => {});
      } else if (!stopped && typeof resumeLiveOutput === 'function') {
        // 非手动停止的断流：自动重新 attach 接管实时输出，避免停在空白 / 只有快照的状态。
        if (!state.streamingSids) state.streamingSids = {};
        state.streamingSids[String(sid)] = true;
        if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
        const fallback = () => {
          keepRecovering(sid, streamError || new Error('连接提前结束'), 120, false).catch(() => {});
        };
        // resumeLiveOutput 内部会吞掉异常并 resolve；必须靠返回值判断是否真的接管成功
        Promise.resolve(resumeLiveOutput(sid)).then((ok) => {
          if (!ok) fallback();
        }).catch(fallback);
      } else {
        keepRecovering(sid, streamError || new Error('连接提前结束'), stopped ? 24 : 120, stopped).catch(() => {});
      }
    }
  }
}
