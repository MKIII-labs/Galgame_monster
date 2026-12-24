'use strict';
/* 流式对话 · recover.js
   断流恢复：attach 重试与任务回放
   原 web/stream.js 拆分而来：按 index.html 中的顺序加载，共享全局作用域。 */
/* 流异常结束（没收到 done）后一直盯到任务真正结束：
   单次 attach 失败或任务还在跑时，每 5 秒再试一次。
   tries 默认 120 次（约 10 分钟）；手动停止只给 24 次（约 2 分钟），
   到点仍不结束就解除界面上的「生成中」，不能让用户一直看到假运行。
   以前只试一次，attach 一失败就没人再管，界面永远停在半截回答上。 */
/* 同一会话只跑一条恢复循环：init 自动恢复、断流收尾、手动停止可能同时触发，
   以前会各自挂一条 attach 并往同一个消息区写 DOM。 */
const _recoverLoops = new Map();
async function keepRecovering(sid, err, tries, stopped) {
  const key = String(sid || '');
  if (!key) return;
  const running = _recoverLoops.get(key);
  if (running) return running;
  const p = _keepRecovering(key, err, tries, stopped).finally(() => {
    if (_recoverLoops.get(key) === p) _recoverLoops.delete(key);
  });
  _recoverLoops.set(key, p);
  return p;
}
async function _keepRecovering(sid, err, tries, stopped) {
  const limit = Math.max(1, Number(tries) || 120);
  // 恢复期间继续显示「生成中 + 停止键」：任务可能真的还在后台跑，
  // 用户必须还能再点一次停止（否则又变成「无内容、无停止按钮」的假死）。
  if (!state.streamingSids) state.streamingSids = {};
  state.streamingSids[String(sid)] = true;
  if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
  let failures = 0;
  if (typeof gmObsLog === 'function') gmObsLog('recover_start', { sid, tries: limit });
  for (let i = 0; i < limit; i++) {
    let r = null;
    try { r = await waitJobThenRefresh(sid); failures = 0; } catch (e) {
      r = null;
      failures += 1;
      // 连续失败通常不是「任务在跑」，而是后端进程已经退出（端口没了）。
      // 以前会继续显示「后台运行中」十分钟且无法终止，这里明确止损。
      if (failures >= 3) {
        if (state.streamingSids) delete state.streamingSids[String(sid)];
        renderSessions();
        if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
        renderMessages();
        toast('后台服务已断开（进程已退出），请重新启动应用', 'error');
        return;
      }
    }
    if (r && r.ok) {
      if (typeof gmObsLog === 'function') gmObsLog('recover_done', { sid, kind: String((r.reason && r.reason.kind) || "") });
      // 任务真正结束：按服务端回放的 end_reason 补一条通知（窗口在后台 / 别的会话才弹）。
      // 关键：服务端只在**异常时**才发 end_reason；拿不到原因 + 落库末条是完整
      // assistant，说明这一轮其实正常完成 —— 不能因为本地流丢过 done 就报「连接中断」。
      if (!stopped) {
        const cur = String(state.sessions.current || '') === String(sid);
        const s = state.sessions.sessions.find((x) => x.id === sid) || null;
        const msgs = (s && Array.isArray(s.messages)) ? s.messages : [];
        const last = msgs.length ? msgs[msgs.length - 1] : null;
        const kind = String((r.reason && r.reason.kind) || '');
        // 两条独立证据：attach 回放到了 done（本轮所有结束路径都会发 done），
        // 或落库末条是完整 assistant。任一成立就按「正常完成」提醒。
        const finishedOk = r.done === true || !!(last && last.role === 'assistant'
                && !last.interrupted && String(last.content || '').trim());
        const text = finishedOk ? String(last.content || '') : '';
        notifyChatDone({
          text: text, error: (finishedOk && !kind) ? null : (err || null), stopped: false, reason: r.reason || null,
          title: cur ? '' : ((s && s.title) || '新对话'), sessionId: sid,
        });
      }
      return;
    }
    // 已被完整接管（用户点了「回到实时输出」/ 新流已经接管 DOM）：恢复循环必须退出，
    // 否则它每 5 秒 pullState + renderMessages 会把正在流式输出的实时行整块冲掉。
    if (r && r.reason === 'taken-over') {
      if (typeof gmObsLog === 'function') gmObsLog('recover_taken_over', { sid });
      return;
    }
    // 网络刚恢复时尽快重连（前几次 1.5s 重试，之后退回 5s，避免长时间断网时高频请求）
    const wait = stopped ? 5000 : (i < 5 ? 1500 : 5000);
    await new Promise((res) => setTimeout(res, wait));
  }
  // 等满上限仍没结束：清掉「后台运行中」标记，避免一直骗人
  if (state.streamingSids) delete state.streamingSids[String(sid)];
  renderSessions();
  if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
  renderMessages();
  if (stopped) {
    toast('已解除界面等待；后台若仍未收尾，可再次点停止或刷新页面', 'error');
    return;
  }
  // 非用户停止的等待超时：给一个可见出口，而不是静默把「生成中」抹掉
  if (!state.recoverTimedOut) state.recoverTimedOut = {};
  state.recoverTimedOut[String(sid)] = true;
  showRecoverTimeoutNote(sid);
  toast('恢复等待已超时：后台可能仍在运行，可点「再次接管」继续，或刷新页面重试', 'error');
}
/** 超时后在最后一条 AI 消息下挂一个「再次接管」入口。 */
function showRecoverTimeoutNote(sid) {
  if (String(state.sessions.current || '') !== String(sid)) return;
  const chat = document.getElementById('chat');
  if (!chat) return;
  const rows = chat.querySelectorAll('.msg.ai');
  const row = rows.length ? rows[rows.length - 1] : null;
  if (!row) return;
  let note = row.querySelector('.recover-timeout-note');
  if (!note) {
    note = document.createElement('div');
    note.className = 'recover-timeout-note';
    (row._wrap || row).appendChild(note);
  }
  note.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = '恢复等待已超时，后台可能仍在运行。';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '再次接管';
  btn.onclick = () => {
    note.remove();
    if (state.recoverTimedOut) delete state.recoverTimedOut[String(sid)];
    resumeLiveOutput(sid).catch(() => {});
  };
  note.appendChild(span);
  note.appendChild(btn);
}
/* 「回到流式输出」：把仍在后台运行的任务重新接到前端。
   本地流还活着（同页切走过）→ 只切回会话，live DOM 由 attachStreamHost 自动挂回；
   否则用 /api/chat/attach 从 0 回放并继续跟随，渲染走与正常发送完全同一条管线。 */
const _resumingOut = new Set();
/* 返回是否真正发起了接管：调用方（断流自动重连）据此决定要不要退回 keepRecovering。
   注意：本函数内部会 toast 并吞掉异常，不能只靠 .catch 判断失败。 */
async function resumeLiveOutput(sid) {
  const key = String(sid || '');
  if (!key || _resumingOut.has(key)) return false;
  if (typeof gmObsLog === 'function') gmObsLog('resume_live', { sid: key });
  const local = streamOf(key);
  // 恢复等待中的 attach 读取不算「本地流已接管」：点「回到实时输出」要换成完整 attach
  const alreadyLocal = !!local && !local.replay;
  const timedOut = !!(state.recoverTimedOut && state.recoverTimedOut[key]);
  if (!alreadyLocal && !(state.streamingSids && state.streamingSids[key]) && !timedOut) {
    toast('这个会话没有正在运行的任务');
    return false;
  }
  if (state.recoverTimedOut) delete state.recoverTimedOut[key];
  _resumingOut.add(key);
  const atCur = () => String(state.sessions.current || '') === key;
  try {
    if (alreadyLocal) {
      // 本地流还活着：切过去即可，live DOM 由 attachStreamHost 挂回末尾
      if (!atCur()) {
        if (typeof selectSession !== 'function') return false;
        await selectSession(key);
      } else if (typeof attachStreamHost === 'function') {
        attachStreamHost(key);
      }
      return true;
    }
    // 停掉正在进行的 attach 恢复读取，等它退出再接管：
    // 否则它会先渲染进度快照、再 pullState 整块重画，把新接管的实时行冲掉。
    const old = _replays.get(key);
    if (old) {
      old.takenOver = true;
      try { if (old.stop) old.stop(); } catch (e) { /* 已关闭 */ }
      for (let i = 0; i < 16 && _replays.has(key); i++) {
        await new Promise((r) => setTimeout(r, 60));
      }
    }
    toast('正在接管输出…');
    if (!atCur()) {
      if (typeof selectSession !== 'function') return false;
      await selectSession(key);
    }
    if (!atCur()) return false;            // 切会话失败：别把新行画进别的会话
    // 接管瞬间把当前半截实时正文作为占位带给新行，避免断线期间正文整段消失
    const oldLive = atCur() ? document.querySelector('#chat .msg.ai[data-live]') : null;
    const seedText = oldLive && typeof oldLive._raw === 'string' ? oldLive._raw : '';
    await streamChat({}, null, { since: 0, seedText });
    return true;
  } catch (e) {
    toast('接管输出失败：' + ((e && e.message) || e), 'error');
    return false;
  } finally {
    _resumingOut.delete(key);
  }
}
/* 断线重连：把 attach 回放的事件重新渲染到界面。
   以前只等 done，用户看到的是落库的进度快照 + 「后台运行中」，期间一个字都不动；
   这里先把快照行换成临时实时行，delta / 思考 / 工具 / 重试状态继续更新，
   任务结束后再由 pullState 用落库结果重画一次（保证最终内容和 markdown 一致）。 */
function startJobReplay(sid) {
  if (String(state.sessions.current || '') !== String(sid)) return null;
  const curStream = state.streams && state.streams[String(sid)];
  if (curStream && !curStream.replay) return null;   // 主链路还活着，别动它的 DOM
  const chat = $('#chat');
  if (!chat) return null;
  // 保留有内容的断线实时行（半截正文 / 「正在自动恢复…」提示），等收尾 pullState 整窗替换；
  // 之前按「页面里有任意非 live AI 行」就删实时行，长会话（有历史 AI 消息）会把半截正文整段抹掉。
  chat.querySelectorAll('.msg.ai[data-live]').forEach((n) => {
    const hasText = String(n._raw || '').trim() || n.querySelector('.reconnect-note');
    if (!hasText) n.remove();
  });
  chat.querySelectorAll('.stream-host').forEach((h) => {
    if (!h.querySelector('.msg')) h.remove();
  });
  return null;
}
/* 进行中的 attach 恢复（按 sid）：手动「回到实时输出」时用它把旧读取停掉，
   避免恢复读取与完整流式渲染两套逻辑同时写消息区。 */
const _replays = new Map();
// 同一会话只允许一条 attach 等待：stop / init / 断流收尾重复调用时复用同一个 Promise，
// 否则多个 reader 会同时回放同一批事件、重复写 DOM。
const _jobWaits = new Map();
/* 断线后任务仍在后台跑：挂 attach 等待结束，期间用结构化进度快照刷新；结束后再拉一次状态对齐。
   返回 { ok, reason }：ok 只代表「任务确实结束了」；reason 是 attach 回放里的
   end_reason（断流期间服务端算好的结束原因，用于补一条带原因的通知）。 */
function waitJobThenRefresh(sid) {
  const key = String(sid || '');
  if (!key) return Promise.resolve({ ok: false, reason: '' });
  const running = _jobWaits.get(key);
  if (running) return running;
  const p = _waitJobThenRefresh(key).finally(() => {
    if (_jobWaits.get(key) === p) _jobWaits.delete(key);
  });
  _jobWaits.set(key, p);
  return p;
}
async function _waitJobThenRefresh(key) {
  const sid = key;
  const h = { takenOver: false, stop: null };   // 被完整接管时会置 takenOver
  // 覆盖旧句柄前先取消：否则旧回放还会继续往同一个消息区写
  const prev = _replays.get(key);
  if (prev && prev !== h) {
    prev.takenOver = true;
    try { if (prev.stop) prev.stop(); } catch (e) { /* 已关闭 */ }
  }
  _replays.set(key, h);
  const pullState = async (scroll = true) => {
    const st = await fetch('/api/state', { headers: authHeaders() });
    if (!st.ok) return null;
    const d = await st.json();
    applySessionsPayload(d.sessions);
    const running = Array.isArray(d.streaming) ? d.streaming : [];
    state.streamingSids = {};
    running.forEach((id) => { state.streamingSids[String(id)] = true; });
    renderSessions();
    if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
    if (String(state.sessions.current || '') === sid) {
      renderMessages();
      if (typeof renderPendingCards === 'function') renderPendingCards();
      renderContextBar(d.context);
      if (scroll) scrollToBottom(true);
    }
    // 后端还在跑就返回 false：不能提前收尾，否则界面把光标收掉、结果却还没落库
    return running.indexOf(String(sid)) < 0;
  };
  let reason = null;
  let sawDone = false;          // attach 回放到 done 事件 = 这一轮确实正常收尾
  // 中途恢复只保留结构化进度快照：先拉一次最新状态，之后每 5 秒刷新一次；
  // 纯文本回放行会丢 step/tool 边界，已移除。
  try { await pullState(); } catch (e) { /* 首帧拉取失败不阻塞 attach */ }
  startJobReplay(sid);
  const poll = setInterval(() => {
    if (!h.takenOver) pullState(false).catch(() => {});
  }, 5000);
  let idleTimer = 0;
  try {
    const res = await fetch('/api/chat/attach', {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ session_id: sid, since: 0 }),
    });
    if (!res.ok || !res.body) {
      // 没有可挂的任务（已结束 / 已过期）：以 /api/state 的 streaming 为准
      if (h.takenOver) return { ok: false, reason: 'taken-over' };
      return { ok: (await pullState()) === true, reason: reason, done: sawDone };
    }
    let stopReading = false;
    const readCtrl = new AbortController();
    // 服务端每 5 秒发 tick；20 秒没有任何事件说明连接已死（半开 TCP 不会自己拒绝）
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!stopReading && !h.takenOver) {
          try { readCtrl.abort(); } catch (e) { /* 已关闭 */ }
        }
      }, 20000);
    };
    // 手动「回到实时输出」时用它立刻掐断恢复读取，避免两套流同时写消息区
    h.stop = () => {
      stopReading = true;
      clearTimeout(idleTimer);
      try { readCtrl.abort(); } catch (e) { /* 已关闭 */ }
    };
    armIdle();
    await readSSE(res, (obj) => {
      armIdle();
      if (obj.type === 'end_reason') reason = obj.reason || null;
      if (obj.type === 'done') { sawDone = true; stopReading = true; }
    }, { signal: readCtrl.signal, shouldStop: () => h.takenOver || stopReading });
    // 已被完整接管：不 pullState（会把刚接管的实时行整块重画掉）
    if (h.takenOver) return { ok: false, reason: 'taken-over' };
    // 只有 /api/state 明确确认「不在跑」才算恢复完成；拉取失败（null）必须继续重试，
    // 否则一次网络抖动就会把仍在后台等待回答的任务当成已结束。
    return { ok: (await pullState()) === true, reason: reason, done: sawDone };
  } catch (e) {
    if (h.takenOver) return { ok: false, reason: 'taken-over' };
    // attach 断了：补一次状态，但只有「后端确认不在跑」才算恢复完成
    try { return { ok: (await pullState()) === true, reason: reason, done: sawDone }; }
    catch (e2) { return { ok: false, reason: reason, done: sawDone }; }
  } finally {
    clearTimeout(idleTimer);
    clearInterval(poll);
    if (_replays.get(key) === h) _replays.delete(key);
  }
}
