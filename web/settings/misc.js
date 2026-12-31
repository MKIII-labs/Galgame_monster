'use strict';
/* 设置弹窗 · misc.js
   输入框自适应 / 语音输入 / Agent 菜单 / 入口绑定
   原 web/settings.js 拆分而来：按 index.html 中的顺序加载，共享全局作用域。 */
/* ============================================================
   输入框自适应
   ============================================================ */
/* 必须与 #input 的样式保持一致：行高 26px、上下内边距合计 8px（base.css 的 #input 规则）。
   高度一律按整行计算，避免可视区停在半行上把文字裁掉。 */
const INPUT_LINE_H = 26;
const INPUT_PAD_V = 8;
const INPUT_MIN_LINES = 2;
const INPUT_MAX_LINES = 12;
let _autoGrowRaf = 0;
function autoGrow() {
  // 同一帧内的多次 input（粘贴 / 程序化设值 / 输入法）合并成一次测量，
  // 避免每次按键都强制 layout 两遍。
  if (_autoGrowRaf) return;
  _autoGrowRaf = requestAnimationFrame(() => {
    _autoGrowRaf = 0;
    const el = $('#input');
    if (!el) return;
    el.style.height = 'auto';
    // scrollHeight 含上下内边距；先折成行数，再夹到 [最小行, 最大行] 并向上取整到整行
    const raw = (el.scrollHeight - INPUT_PAD_V) / INPUT_LINE_H;
    const lines = Math.max(INPUT_MIN_LINES, Math.min(INPUT_MAX_LINES, Math.ceil(raw - 0.05)));
    const next = lines * INPUT_LINE_H + INPUT_PAD_V;
    // 必须无条件写回：上面为了量 scrollHeight 把 height 设成了 auto，
    // 若因为「行数没变」而跳过写回，元素会停在 auto（只剩一行高），
    // 表现为多行内容被压成一行、只能内部滚动。
    el.style.height = next + 'px';
    el._lastH = next;
    syncSendBtn();
    // `/` 指令语法镜像与输入框共用高度 / 内容；程序化改值（命令执行、撤回、模板）后也要同步
    if (typeof cmpRenderInputOverlay === 'function') cmpRenderInputOverlay();
  });
}
/* ============================================================
   语音输入（本地实时流式识别：边说边出字 → 可选 AI 矫正 → 填输入框）
   默认目标是 Solo 主输入框；其它输入框（如大厅弹窗）调用 toggleMic 时
   传入自己的 inputId / btnId / onUI 即可复用同一套录音与识别。
   ============================================================ */
const STT_CHUNK_MS = 250;      // 每 0.25 秒把新录音发给后端做一次流式识别（更细，首字更快）
const mic = {
  active: false, busy: false, busyKind: '', gen: 0,
  stream: null, ctx: null, source: null, node: null, sink: null,
  pending: [], sampleRate: 48000, timer: null, pusher: null, startedAt: 0,
  sid: '', prefix: '', text: '', sending: false,
  inputId: '', btnId: '', onUI: null,   // 为空 = Solo 主输入框 / 主麦克风按钮
  doneTimer: 0,
};
// 当前录音要写回的输入框与要改状态的按钮。
// 指定了 id 但元素已经不在了（弹窗关掉）就返回 null，绝不回落到 Solo 主输入框。
function micEl() {
  return mic.inputId ? document.getElementById(mic.inputId) : $('#input');
}
function micBtnEl() {
  return mic.btnId ? document.getElementById(mic.btnId) : $('#btn-mic');
}
function clearMicDoneTimer() {
  if (mic.doneTimer) {
    clearTimeout(mic.doneTimer);
    mic.doneTimer = 0;
  }
}
// 语音按钮的视觉状态：idle / recording（声波）/ finishing（收尾旋转）/ polishing（AI 星火）/ done（完成对勾）
function applyMicBtnState(btn, stateName, secs) {
  if (!btn) return;
  if (stateName !== 'done') clearMicDoneTimer();
  btn.classList.toggle('recording', stateName === 'recording');
  btn.classList.toggle('stt-finishing', stateName === 'finishing');
  btn.classList.toggle('stt-polishing', stateName === 'polishing');
  btn.classList.toggle('stt-done', stateName === 'done');
  btn.classList.toggle('busy', stateName === 'finishing' || stateName === 'polishing');
  if (btn.dataset.micState !== stateName) {
    btn.dataset.micState = stateName;
    if (stateName === 'recording') {
      btn.innerHTML = '<span class="mic-wave" aria-hidden="true"><i></i><i></i><i></i></span>';
    } else {
      const ico = stateName === 'polishing' ? 'sparkle' : (stateName === 'done' ? 'check' : 'mic');
      btn.innerHTML = icon(ico);
    }
  }
  btn.title = stateName === 'recording' ? ('录音中 ' + (secs || 0) + 's（点一下停止）')
    : stateName === 'finishing' ? '正在收尾识别…'
    : stateName === 'polishing' ? '正在 AI 矫正…'
    : stateName === 'done' ? '识别完成，可以发送了'
    : '语音输入：点一下开始，边说边出字；再点一下停止';
}
// 不是 Solo 主输入框时，用宿主自己的按钮绘制逻辑
function micSetUI(on, secs) {
  if (mic.onUI) {
    try { mic.onUI(on, secs || 0, !!mic.busy); } catch (e) { /* 忽略 */ }
    return;
  }
  const btn = micBtnEl();
  if (!btn) return;
  if (on) applyMicBtnState(btn, 'recording', secs);
  else if (mic.busy) applyMicBtnState(btn, mic.busyKind === 'polishing' ? 'polishing' : 'finishing', secs);
  else applyMicBtnState(btn, 'idle', secs);
}
function toggleMic(inputId, btnId, onUI) {
  if (mic.busy) return;                 // 启动/停止进行中，忽略连点
  if (mic.active) {
    // 另一个输入框正在录音时不抢麦
    if (inputId && (mic.inputId || 'input') !== inputId) return;
    return micStop();
  }
  return micStart({ inputId: inputId || '', btnId: btnId || '', onUI: onUI || null });
}
// 关掉指定输入框上的录音（弹窗关闭 / 切换模式时用）
function micStopIf(inputId) {
  if (!mic.active) return null;
  if ((mic.inputId || 'input') !== (inputId || 'input')) return null;
  return micStop();
}
// 把当前识别文本 + 录音前已有文字写回输入框
function setMicInput() {
  const input = micEl();
  if (!input) return;
  input.value = (mic.prefix ? mic.prefix + ' ' : '') + (mic.text || '');
  micAfterWrite(input);
}
// 写回后：Solo 主输入框要自适应高度；其它输入框派发 input 事件，
// 让宿主（如引导制作弹窗）把自己的草稿状态同步过去
function micAfterWrite(input) {
  const main = $('#input');
  if (input !== main) input.dispatchEvent(new Event('input', { bubbles: true }));
  if (input === main) autoGrow();
  try {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  } catch (e) { /* 忽略 */ }
}
async function sttStart() {
  const r = await api('/api/stt/start', {});
  if (!r || !r.ok) throw new Error((r && r.error) || '无法开始识别');
  return r.sid;
}
async function sttChunk(sid, buf) {
  const res = await fetch('/api/stt/chunk', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/octet-stream', 'X-Stt-Sid': sid }),
    body: buf,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data.text || '';
}
async function sttFinish(sid) {
  const r = await api('/api/stt/finish', { sid: sid });
  return (r && r.ok) ? (r.text || '') : '';
}
// 定时把累积的新录音送去识别
async function micPush() {
  if (!mic.active || !mic.sid || mic.sending) return;   // sid 未就绪时先攒着，不丢录音
  const gen = mic.gen;
  const pend = mic.pending;
  mic.pending = [];
  if (!pend.length) return;
  const pcm = pcmEncodePcm16(pcmResample(pcmConcatF32(pend), mic.sampleRate, 16000));
  mic.sending = true;
  try {
    const text = await sttChunk(mic.sid, pcm);
    if (gen === mic.gen && mic.active && text) { mic.text = text; setMicInput(); }
  } catch (e) {
    /* 单次失败忽略，下一轮继续 */
  } finally {
    mic.sending = false;
  }
}
async function micStart(opts) {
  if (mic.busy) return;
  const o = opts || {};
  const inputId = o.inputId || '';
  // 指定了输入框但元素不在（弹窗已关）就别录，免得把字写进 Solo 主输入框
  if (inputId && !document.getElementById(inputId)) return;
  mic.busy = true;
  const gen = ++mic.gen;
  mic.inputId = inputId;
  mic.btnId = o.btnId || '';
  mic.onUI = o.onUI || null;
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('当前浏览器不支持麦克风采集');
      return;
    }
    // 先要麦克风：权限弹窗立即出现，不被后端模型加载拖住
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      toast('无法访问麦克风（请检查系统或浏览器权限）');
      return;
    }
    if (gen !== mic.gen) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* 忽略 */ }
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    try { await ctx.resume(); } catch (e) { /* 忽略 */ }
    if (!ctx.createScriptProcessor) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* 忽略 */ }
      try { ctx.close(); } catch (e) { /* 忽略 */ }
      toast('当前浏览器不支持录音采集方式');
      return;
    }
    const source = ctx.createMediaStreamSource(stream);
    const node = ctx.createScriptProcessor(4096, 1, 1);
    const sink = ctx.createGain();
    sink.gain.value = 0;                 // 静音，避免麦克风原声回放到扬声器
    mic.stream = stream; mic.ctx = ctx; mic.source = source; mic.node = node; mic.sink = sink;
    mic.pending = []; mic.sampleRate = ctx.sampleRate || 48000;
    mic.sid = ''; mic.text = ''; mic.sending = false;      // sid 稍后拿到（录音先缓冲，不丢）
    mic.prefix = (micEl() ? micEl().value : '').replace(/\s*$/, '');
    if (typeof commitSttAppliedAcceptance === 'function') commitSttAppliedAcceptance();
    hideSttChip();
    const sidPromise = sttStart();            // 后端并行加载模型
    node.onaudioprocess = (e) => {
      mic.pending.push(new Float32Array(e.inputBuffer.getChannelData(0)));   // 复制一份
    };
    source.connect(node); node.connect(sink); sink.connect(ctx.destination);
    mic.active = true;
    mic.startedAt = Date.now();
    micSetUI(true, 0);
    mic.timer = setInterval(() => micSetUI(true, Math.round((Date.now() - mic.startedAt) / 1000)), 500);
    mic.pusher = setInterval(micPush, STT_CHUNK_MS);
    mic.busy = false;                    // 已在录音，允许停止 / 再点
    syncSendBtn();
    sidPromise.then((sid) => {
      if (gen === mic.gen && mic.active) mic.sid = sid;
    }).catch((e) => {
      if (gen === mic.gen && mic.active) { toast(e.message || String(e)); micStop(); }
    });
  } finally {
    mic.busy = false;
    if (!mic.active) {                   // 没起来（无权限 / 不支持）：清掉这次的目标
      mic.inputId = ''; mic.btnId = ''; mic.onUI = null;
      micSetUI(false, 0);                 // 防止按钮停在旧的完成/录音态
    }
    syncSendBtn();
  }
}
/* ---- 后台 AI 矫正状态：原文先落地，修正在后台异步到达 ---- */
const sttPolish = {
  seq: 0, ctrl: null, active: false,
  inputId: '', isMain: false, btnId: '', onUI: null,
};
function cancelSttPolish() {
  sttPolish.seq += 1;
  const wasActive = sttPolish.active;
  if (sttPolish.ctrl) { try { sttPolish.ctrl.abort(); } catch (e) { /* 忽略 */ } sttPolish.ctrl = null; }
  sttPolish.active = false;
  if (wasActive && !mic.active && !mic.busy) {
    const btn = sttPolish.btnId ? document.getElementById(sttPolish.btnId)
      : (sttPolish.isMain ? $('#btn-mic') : null);
    if (sttPolish.onUI) { try { sttPolish.onUI(false, 0, false); } catch (e) { /* 忽略 */ } }
    else if (btn && btn.dataset.micState === 'polishing') applyMicBtnState(btn, 'idle', 0);
  }
}
function flashDoneBtn(btnId, onUI) {
  if (onUI) { try { onUI(false, 0, false); } catch (e) { /* 忽略 */ } return; }
  const btn = btnId ? document.getElementById(btnId) : $('#btn-mic');
  if (!btn) return;
  if (mic.doneTimer) { clearTimeout(mic.doneTimer); mic.doneTimer = 0; }
  applyMicBtnState(btn, 'done', 0);
  mic.doneTimer = setTimeout(() => {
    mic.doneTimer = 0;
    if (!mic.active && !mic.busy && btn.dataset.micState === 'done') applyMicBtnState(btn, 'idle', 0);
  }, 1400);
}
function finishPolishUI(ok, seq) {
  if (seq && seq !== sttPolish.seq) return;
  const btnId = sttPolish.btnId;
  const onUI = sttPolish.onUI;
  if (!ok) {
    if (onUI) { try { onUI(false, 0, false); } catch (e) { /* 忽略 */ } return; }
    const btn = btnId ? document.getElementById(btnId) : (sttPolish.isMain ? $('#btn-mic') : null);
    if (btn && !mic.active && !mic.busy && btn.dataset.micState === 'polishing') applyMicBtnState(btn, 'idle', 0);
    return;
  }
  flashDoneBtn(btnId, onUI);
}
function speechPolishRequestId() {
  try {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  } catch (e) { /* 忽略 */ }
  return 'stt-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
}
function speechPolishRecentMessages() {
  try {
    const s = typeof curSession === 'function' ? curSession() : null;
    const msgs = s && Array.isArray(s.messages) ? s.messages : [];
    const out = [];
    for (let i = msgs.length - 1; i >= 0 && out.length < 4; i -= 1) {
      const m = msgs[i];
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      const content = String(m.content == null ? '' : m.content).trim();
      if (!content) continue;
      out.unshift({ role: m.role, content: content.slice(0, 400) });
    }
    return out;
  } catch (e) { return []; }
}
function sttSetInputValue(input, value) {
  if (!input) return;
  input.value = value;
  if (input === $('#input')) autoGrow();
  else input.dispatchEvent(new Event('input', { bubbles: true }));
  if (document.activeElement === input) {
    try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* 忽略 */ }
  }
}
async function micStop() {
  if (!mic.active || mic.busy) return;
  mic.busy = true;                       // 仅覆盖收尾识别；原文写入后立即释放，可发送 / 继续编辑
  mic.busyKind = 'finishing';
  const gen = ++mic.gen;
  const onUI = mic.onUI;
  const inputId = mic.inputId || '';
  const btnId = mic.btnId || '';
  const isMain = !inputId;
  mic.active = false;
  clearInterval(mic.timer); mic.timer = null;
  clearInterval(mic.pusher); mic.pusher = null;
  micSetUI(false, 0);                    // 按钮进入收尾旋转态
  try { mic.node.onaudioprocess = null; } catch (e) { /* 忽略 */ }
  try { mic.source.disconnect(); mic.node.disconnect(); mic.sink.disconnect(); } catch (e) { /* 忽略 */ }
  try { mic.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* 忽略 */ }
  const rate = mic.sampleRate;
  try { mic.ctx.close(); } catch (e) { /* 忽略 */ }
  const pend = mic.pending; mic.pending = [];
  mic.stream = mic.ctx = mic.source = mic.node = mic.sink = null;
  mic.sending = false;
  const sid = mic.sid; mic.sid = '';
  const prefix = mic.prefix;
  cancelSttPolish();
  syncSendBtn();                         // 收尾识别期间仍禁用发送，避免发出半截内容
  let released = false;
  try {
    let text = '';
    if (pend.length) {                   // 把最后一段没送出的音频补上
      try { mic.text = (await sttChunk(sid, pcmEncodePcm16(pcmResample(pcmConcatF32(pend), rate, 16000)))) || mic.text; }
      catch (e) { /* 忽略 */ }
    }
    text = mic.text || '';
    try { const f = await sttFinish(sid); if (f) text = f; } catch (e) { /* 忽略 */ }
    text = (text || '').trim();
    mic.text = text;
    if (gen === mic.gen) setMicInput();
    if (!text) { toast('没听清，请再说一次'); return; }
    // 原文已写入输入框：立即释放忙状态，允许发送 / 编辑 / 再次录音
    mic.busy = false; mic.busyKind = '';
    released = true;
    mic.inputId = ''; mic.btnId = ''; mic.onUI = null;
    syncSendBtn();
    const input = inputId ? document.getElementById(inputId) : $('#input');
    if (input) {
      input.focus();
      try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* 忽略 */ }
    }
    const mode = speechPolishModeOf(state.config || {});
    if (mode !== 'off' && text) {
      startSttPolish({
        raw: text, prefix: prefix, snapshot: input ? input.value : '',
        mode: mode, inputId: inputId, isMain: isMain, btnId: btnId, onUI: onUI,
      });
    } else {
      cancelSttPolish();
      flashDoneBtn(btnId, onUI);
    }
  } finally {
    if (!released) {
      mic.busy = false;
      mic.busyKind = '';
      mic.inputId = ''; mic.btnId = ''; mic.onUI = null;
      if (onUI) { try { onUI(false, 0, false); } catch (e) { /* 忽略 */ } }
      else micSetUI(false, 0);
      syncSendBtn();
    }
  }
}
/* 启动一次后台 AI 矫正；只有输入框仍是原始转写快照且未被取消时才应用结果 */
async function startSttPolish(opts) {
  const o = opts || {};
  const raw = String(o.raw || '').trim();
  const mode = o.mode || speechPolishModeOf(state.config || {});
  if (!raw || mode === 'off') return;
  const prefix = o.prefix || '';
  const inputId = o.inputId || '';
  const isMain = o.isMain != null ? !!o.isMain : !inputId;
  const btnId = o.btnId || '';
  const onUI = o.onUI || null;
  const snapshot = o.snapshot != null ? String(o.snapshot) : '';
  const cfg = state.config || {};
  const showDiff = o.showDiff != null ? !!o.showDiff : cfg.speech_polish_show_diff !== false;
  cancelSttPolish();
  const seq = ++sttPolish.seq;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  sttPolish.active = true;
  sttPolish.ctrl = ctrl;
  sttPolish.inputId = inputId;
  sttPolish.isMain = isMain;
  sttPolish.btnId = btnId;
  sttPolish.onUI = onUI;
  if (!o.keepChip) {
    const chip = $('#stt-chip');
    if (chip) chip.classList.add('hidden');
    hideSttDiff();
  }
  if (onUI) { try { onUI(false, 0, true); } catch (e) { /* 忽略 */ } }
  else {
    const btn = btnId ? document.getElementById(btnId) : (isMain ? $('#btn-mic') : null);
    if (btn) applyMicBtnState(btn, 'polishing', 0);
  }
  const allowContext = cfg.speech_polish_context !== false;
  const body = {
    request_id: speechPolishRequestId(),
    mode: mode,
    raw_text: raw,
    options: {
      allow_context: allowContext, show_diff: showDiff,
      verify: cfg.speech_polish_verify !== false,
      log: cfg.speech_polish_log !== false,
    },
  };
  if (allowContext) {
    body.context = {
      app_mode: (state && state.uiMode) || 'solo',
      language: 'zh',
      input_before: prefix,
      input_after: '',
      selected_text: '',
      recent_messages: speechPolishRecentMessages(),
    };
  }
  let r = null;
  try {
    r = await api('/api/stt/polish', body, { timeout: 20000, signal: ctrl ? ctrl.signal : undefined });
  } catch (e) {
    if (seq !== sttPolish.seq) return;   // 已取消 / 被新一轮请求取代
  }
  if (seq !== sttPolish.seq) return;
  sttPolish.active = false;
  sttPolish.ctrl = null;
  if (!r || !r.ok) {
    finishPolishUI(false, seq);
    return;
  }
  handlePolishResult(r, {
    raw: raw, prefix: prefix, snapshot: snapshot,
    inputId: inputId, isMain: isMain, showDiff: showDiff,
  });
}
function handlePolishResult(r, meta) {
  const input = meta.inputId ? document.getElementById(meta.inputId) : $('#input');
  const raw = String(r.raw != null ? r.raw : meta.raw);
  const corrected = String(r.corrected != null ? r.corrected : (r.text != null ? r.text : raw));
  const status = String(r.status || '');
  if (!input) { finishPolishUI(false); return; }
  if (input.value !== meta.snapshot) { finishPolishUI(false); return; }   // 用户已编辑：丢弃结果
  const edits = Array.isArray(r.edits) ? r.edits : [];
  if (status === 'suggest' && corrected && corrected !== raw) {
    if (meta.isMain) {
      showSttChip(raw, meta.prefix, {
        status: 'suggest', corrected: corrected, edits: edits, showDiff: meta.showDiff,
      });
    }
    finishPolishUI(true);
    return;
  }
  if (status === 'applied' && corrected && corrected !== raw) {
    const nextValue = (meta.prefix ? meta.prefix + ' ' : '') + corrected;
    sttSetInputValue(input, nextValue);
    if (meta.isMain) {
      showSttChip(raw, meta.prefix, {
        status: 'applied', corrected: corrected, edits: edits, showDiff: meta.showDiff,
      });
    }
    finishPolishUI(true);
    return;
  }
  finishPolishUI(status === 'no_change');
}
/* ---- 「AI 已矫正」提示条：查看差异 / 撤回原文 / 重新整理 / 建议采纳 ---- */
function showSttChip(rawText, prefix, opts) {
  const chip = $('#stt-chip');
  if (!chip) return;
  const o = opts || {};
  const status = o.status === 'suggest' ? 'suggest' : 'applied';
  const corrected = String(o.corrected || '');
  const showDiff = o.showDiff !== false && !!corrected && corrected !== rawText;
  chip._raw = rawText;
  chip._prefix = prefix || '';
  chip._corrected = corrected;
  chip._status = status;
  chip._showDiff = showDiff;
  chip._diffOpen = showDiff;
  chip._edits = Array.isArray(o.edits) ? o.edits : [];
  const label = $('#stt-chip-label');
  if (label) {
    label.textContent = status === 'suggest' ? ('AI 建议：' + corrected) : 'AI 已矫正';
    label.title = status === 'suggest' ? corrected : '';
  }
  const toggle = $('#stt-diff-toggle');
  if (toggle) {
    toggle.classList.toggle('hidden', !showDiff);
    toggle.textContent = chip._diffOpen ? '隐藏差异' : '查看差异';
  }
  const revert = $('#stt-revert');
  if (revert) revert.classList.toggle('hidden', status === 'suggest');
  const accept = $('#stt-suggest-accept');
  if (accept) accept.classList.toggle('hidden', status !== 'suggest');
  const dismiss = $('#stt-suggest-dismiss');
  if (dismiss) dismiss.classList.toggle('hidden', status !== 'suggest');
  const retry = $('#stt-retry');
  if (retry) retry.classList.remove('hidden');
  chip._acceptSent = false;
  chip.classList.remove('hidden');
  if (showDiff && chip._diffOpen) renderSttDiff(rawText, corrected, chip._edits);
  else hideSttDiff();
}
function renderSttDiff(raw, corrected, edits) {
  const box = $('#stt-diff');
  if (!box) return;
  box.innerHTML = '';
  const list = Array.isArray(edits)
    ? edits.filter((e) => e && Number.isInteger(e.start) && Number.isInteger(e.end)
        && e.start >= 0 && e.end >= e.start && e.end <= raw.length
        && raw.slice(e.start, e.end) === String(e.from == null ? '' : e.from))
      .sort((a, b) => a.start - b.start || a.end - b.end)
    : [];
  if (!list.length) {
    box.textContent = corrected;
    box.classList.remove('hidden');
    return;
  }
  let cursor = 0;
  let bad = false;
  for (const e of list) {
    if (e.start < cursor) { bad = true; break; }
    if (e.start > cursor) box.appendChild(document.createTextNode(raw.slice(cursor, e.start)));
    const title = e.reason || e.type || '';
    const del = document.createElement('del');
    del.textContent = raw.slice(e.start, e.end);
    if (title) del.title = title;
    const ins = document.createElement('ins');
    ins.textContent = String(e.to == null ? '' : e.to);
    if (title) ins.title = title;
    box.appendChild(del);
    box.appendChild(ins);
    cursor = e.end;
  }
  if (bad) {
    box.innerHTML = '';
    box.textContent = corrected;
  } else if (cursor < raw.length) {
    box.appendChild(document.createTextNode(raw.slice(cursor)));
  }
  box.classList.remove('hidden');
}
function hideSttDiff() {
  const box = $('#stt-diff');
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
}
function toggleSttDiff() {
  const chip = $('#stt-chip');
  if (!chip || chip._raw == null || !chip._showDiff) return;
  chip._diffOpen = !chip._diffOpen;
  const toggle = $('#stt-diff-toggle');
  if (toggle) toggle.textContent = chip._diffOpen ? '隐藏差异' : '查看差异';
  if (chip._diffOpen) renderSttDiff(chip._raw, chip._corrected || '', chip._edits || []);
  else hideSttDiff();
}
function hideSttChip() {
  const chip = $('#stt-chip');
  if (chip) {
    chip.classList.add('hidden');
    chip._raw = ''; chip._prefix = ''; chip._corrected = '';
    chip._status = ''; chip._showDiff = false; chip._diffOpen = false; chip._edits = [];
    chip._acceptSent = false;
  }
  hideSttDiff();
  cancelSttPolish();
}
/* ---- 自动学习反馈：采纳 / 拒绝 / 手动修正（仅在本地累计，生成候选后仍需确认） ---- */
function speechFeedbackEnabled() {
  const cfg = (state && state.config) || {};
  return cfg.speech_polish_auto_learn !== false;
}
function sendSpeechFeedback(action, edits) {
  if (!speechFeedbackEnabled()) return;
  const list = (Array.isArray(edits) ? edits : []).map((e) => ({
    from: String(e && e.from != null ? e.from : ''),
    to: String(e && e.to != null ? e.to : ''),
    type: String(e && e.type != null ? e.type : ''),
  })).filter((e) => e.from && e.to && e.from !== e.to);
  if (!list.length) return;
  try {
    api('/api/stt/feedback', { action: action, edits: list }, { timeout: 10000 })
      .then((r) => { if (r && r.ok && typeof refreshSpeechLearnIfLoaded === 'function') refreshSpeechLearnIfLoaded(); })
      .catch(() => { /* 学习记录失败不影响主流程 */ });
  } catch (e) { /* 忽略 */ }
}
/* 用户发送/开始新录音时保留 AI 修正 → 视为采纳自动应用的改动 */
function commitSttAppliedAcceptance() {
  const chip = $('#stt-chip');
  if (!chip || chip._status !== 'applied' || chip._acceptSent) return;
  chip._acceptSent = true;
  sendSpeechFeedback('accept', chip._edits);
}
/* 用户在输入框手动修改 AI 结果：记录最小差异跨度 (from → to) */
function recordSttManualCorrection() {
  const chip = $('#stt-chip');
  const input = $('#input');
  if (!chip || !input || chip._raw == null || !chip._status) return;
  const prefix = chip._prefix || '';
  let cur = input.value || '';
  if (prefix && cur.indexOf(prefix + ' ') === 0) cur = cur.slice(prefix.length + 1);
  else if (prefix && cur.indexOf(prefix) === 0) cur = cur.slice(prefix.length);
  const base = String(chip._status === 'applied' ? (chip._corrected || chip._raw) : chip._raw);
  if (!base || !cur || base === cur) return;
  let p = 0;
  while (p < base.length && p < cur.length && base[p] === cur[p]) p += 1;
  let s = 0;
  while (s < base.length - p && s < cur.length - p
    && base[base.length - 1 - s] === cur[cur.length - 1 - s]) s += 1;
  const from = base.slice(p, base.length - s);
  const to = cur.slice(p, cur.length - s);
  if (!from || !to || from === to) return;
  if (from.length > 30 || to.length > 30) return;
  sendSpeechFeedback('manual', [{ from: from, to: to }]);
}
function revertSttChip() {
  const chip = $('#stt-chip');
  if (!chip || chip._raw == null || chip._status === 'suggest') return;
  sendSpeechFeedback('reject', chip._edits);
  const input = $('#input');
  if (!input) return;
  input.value = (chip._prefix ? chip._prefix + ' ' : '') + chip._raw;
  autoGrow();
  try { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* 忽略 */ }
  hideSttChip();
  toast('已恢复原始转写');
}
function acceptSttSuggestion() {
  const chip = $('#stt-chip');
  if (!chip || chip._status !== 'suggest' || chip._raw == null) return;
  sendSpeechFeedback('accept', chip._edits);
  const input = $('#input');
  if (!input) return;
  sttSetInputValue(input, (chip._prefix ? chip._prefix + ' ' : '') + (chip._corrected || ''));
  hideSttChip();
  toast('已采纳建议');
}
function dismissSttSuggestion() {
  const chip = $('#stt-chip');
  if (chip && chip._status === 'suggest') sendSpeechFeedback('reject', chip._edits);
  hideSttChip();
}
function retrySttPolish() {
  const chip = $('#stt-chip');
  const input = $('#input');
  if (!chip || chip._raw == null || !input) return;
  const mode = speechPolishModeOf(state.config || {});
  if (mode === 'off') { toast('AI 矫正已关闭，可在「设置 → 语音与提醒」中开启'); return; }
  startSttPolish({
    raw: chip._raw, prefix: chip._prefix || '', snapshot: input.value,
    mode: mode, inputId: '', isMain: true, btnId: '', onUI: null, keepChip: true,
  });
}
/* ---- 设置页：基础语音词典管理（即时读写 data/glossary.json） ---- */
let _speechGlossary = [];
let _speechGlossaryLoaded = false;
let _speechGlossaryLoading = null;
let _speechGlossaryBusy = false;
function speechGlossaryRows() {
  const filterEl = $('#speech-glossary-filter');
  const filter = String(filterEl ? filterEl.value : '').trim().toLowerCase();
  if (!filter) return _speechGlossary;
  return _speechGlossary.filter((e) => {
    const hay = [e.term].concat(Array.isArray(e.aliases) ? e.aliases : []).join(' ').toLowerCase();
    return hay.indexOf(filter) >= 0;
  });
}
function renderSpeechGlossaryUI() {
  const box = $('#speech-glossary-list');
  if (!box) return;
  box.innerHTML = '';
  const status = $('#speech-glossary-status');
  const rows = speechGlossaryRows();
  if (status) {
    status.textContent = _speechGlossaryLoaded
      ? (rows.length === _speechGlossary.length
        ? ('共 ' + _speechGlossary.length + ' 条（修改即时保存）')
        : ('筛选出 ' + rows.length + ' / ' + _speechGlossary.length + ' 条'))
      : '正在读取词典…';
  }
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = _speechGlossary.length
      ? '没有匹配的词条'
      : '还没有词条。在上面填写术语和别名后点「添加词条」。';
    box.appendChild(empty);
    return;
  }
  rows.forEach((entry) => {
    const row = document.createElement('div');
    row.className = 'speech-glossary-item';
    const main = document.createElement('div');
    main.className = 'speech-glossary-main';
    const term = document.createElement('b');
    term.className = 'speech-glossary-term';
    term.textContent = entry.term;
    main.appendChild(term);
    const aliases = Array.isArray(entry.aliases) ? entry.aliases : [];
    if (aliases.length) {
      const alias = document.createElement('span');
      alias.className = 'speech-glossary-alias';
      alias.textContent = '别名：' + aliases.join('、');
      main.appendChild(alias);
    }
    const meta = document.createElement('div');
    meta.className = 'speech-glossary-meta';
    const lockLabel = document.createElement('label');
    lockLabel.className = 'speech-glossary-lock';
    const lock = document.createElement('input');
    lock.type = 'checkbox';
    lock.checked = !!entry.locked;
    lock.onchange = () => toggleSpeechGlossaryLock(entry.term, lock.checked);
    lockLabel.appendChild(lock);
    lockLabel.appendChild(document.createTextNode('锁定'));
    meta.appendChild(lockLabel);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ghost danger speech-glossary-del';
    del.textContent = '删除';
    del.onclick = () => deleteSpeechGlossaryEntry(entry.term);
    meta.appendChild(del);
    row.appendChild(main);
    row.appendChild(meta);
    box.appendChild(row);
  });
}
function loadSpeechGlossaryUI() {
  if (_speechGlossaryLoading) return _speechGlossaryLoading;
  _speechGlossaryLoading = (async () => {
    try {
      const r = await api('/api/stt/glossary', {}, { method: 'GET' });
      if (r && r.ok && Array.isArray(r.entries)) {
        _speechGlossary = r.entries;
        _speechGlossaryLoaded = true;
      }
    } catch (e) {
      const status = $('#speech-glossary-status');
      if (status) status.textContent = '读取词典失败：' + e;
    } finally {
      _speechGlossaryLoading = null;
      renderSpeechGlossaryUI();
    }
  })();
  return _speechGlossaryLoading;
}
function speechGlossaryPayload(entries) {
  return entries.map((e) => ({
    term: e.term, aliases: Array.isArray(e.aliases) ? e.aliases : [],
    type: e.type || 'term', locked: !!e.locked,
    weight: Number(e.weight) || 1, source: e.source || 'manual',
  }));
}
async function putSpeechGlossary(entries) {
  if (_speechGlossaryBusy) return false;
  _speechGlossaryBusy = true;
  try {
    const r = await api('/api/stt/glossary', { entries: speechGlossaryPayload(entries) }, { method: 'PUT' });
    if (!r || !r.ok) throw new Error((r && r.error) || '保存词典失败');
    _speechGlossary = Array.isArray(r.entries) ? r.entries : entries;
    _speechGlossaryLoaded = true;
    renderSpeechGlossaryUI();
    return true;
  } catch (e) {
    toastErr('保存语音词典', e);
    renderSpeechGlossaryUI();
    return false;
  } finally {
    _speechGlossaryBusy = false;
  }
}
async function addSpeechGlossaryEntry() {
  const termEl = $('#speech-glossary-term');
  const aliasesEl = $('#speech-glossary-aliases');
  const lockEl = $('#speech-glossary-locked');
  const term = String(termEl ? termEl.value : '').trim();
  if (!term) { toast('请先填写术语', 'error'); if (termEl) termEl.focus(); return; }
  if (term.length > 80) { toast('术语过长（最多 80 字）', 'error'); return; }
  const aliases = String(aliasesEl ? aliasesEl.value : '')
    .split(/[,，;；、\n]+/).map((s) => s.trim()).filter((s) => s && s !== term);
  const next = speechGlossaryPayload(_speechGlossary);
  const idx = next.findIndex((e) => e.term === term);
  if (idx >= 0) {
    next[idx].aliases = Array.from(new Set(next[idx].aliases.concat(aliases)));
    next[idx].locked = next[idx].locked || !!(lockEl && lockEl.checked);
    next[idx].source = next[idx].source || 'manual';
  } else {
    next.push({
      term: term, aliases: Array.from(new Set(aliases)), type: 'term',
      locked: !!(lockEl && lockEl.checked), weight: 1, source: 'manual',
    });
  }
  if (next.length > 200) { toast('词典最多 200 条', 'error'); return; }
  if (!(await putSpeechGlossary(next))) return;
  if (termEl) termEl.value = '';
  if (aliasesEl) aliasesEl.value = '';
  if (lockEl) lockEl.checked = false;
  toast(idx >= 0 ? ('已更新词条：' + term) : ('已添加词条：' + term));
}
function clearSpeechGlossaryForm() {
  const termEl = $('#speech-glossary-term');
  const aliasesEl = $('#speech-glossary-aliases');
  const lockEl = $('#speech-glossary-locked');
  if (termEl) termEl.value = '';
  if (aliasesEl) aliasesEl.value = '';
  if (lockEl) lockEl.checked = false;
  if (termEl) termEl.focus();
}
async function deleteSpeechGlossaryEntry(term) {
  const next = speechGlossaryPayload(_speechGlossary).filter((e) => e.term !== term);
  if (!(await putSpeechGlossary(next))) return;
  toast('已删除词条：' + term);
}
async function toggleSpeechGlossaryLock(term, locked) {
  const next = speechGlossaryPayload(_speechGlossary).map((e) => {
    if (e.term === term) e.locked = !!locked;
    return e;
  });
  if (!(await putSpeechGlossary(next))) return;
  toast(locked ? ('已锁定词条：' + term) : ('已取消锁定：' + term));
}
function initSpeechGlossaryUI() {
  const add = $('#speech-glossary-add');
  if (add) add.onclick = addSpeechGlossaryEntry;
  const clear = $('#speech-glossary-clear');
  if (clear) clear.onclick = clearSpeechGlossaryForm;
  const term = $('#speech-glossary-term');
  if (term) {
    term.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); addSpeechGlossaryEntry(); }
    });
  }
  const filter = $('#speech-glossary-filter');
  if (filter) filter.addEventListener('input', renderSpeechGlossaryUI);
}
/* ---- 设置页：最近自动学习候选（确认后加入词典 / 忽略） ---- */
let _speechLearn = [];
let _speechLearnLoaded = false;
let _speechLearnLoading = null;
function renderSpeechLearnUI() {
  const box = $('#speech-learn-list');
  if (!box) return;
  box.innerHTML = '';
  if (!_speechLearnLoaded) {
    const loading = document.createElement('div');
    loading.className = 'hint';
    loading.textContent = '正在读取自动学习候选…';
    box.appendChild(loading);
    return;
  }
  if (!_speechLearn.length) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = '暂无候选。采纳 / 拒绝建议或手动修正同一处累计 2 次后，会在这里生成候选。';
    box.appendChild(empty);
    return;
  }
  _speechLearn.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'speech-glossary-item';
    const main = document.createElement('div');
    main.className = 'speech-glossary-main';
    const term = document.createElement('b');
    term.className = 'speech-glossary-term';
    term.textContent = String(item.corrected || '');
    main.appendChild(term);
    const alias = document.createElement('span');
    alias.className = 'speech-glossary-alias';
    alias.textContent = '误识别：' + String(item.raw || '') + '（累计 ' + String(item.count || 0) + ' 次）';
    main.appendChild(alias);
    const meta = document.createElement('div');
    meta.className = 'speech-glossary-meta';
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.className = 'ghost';
    accept.textContent = '确认加入词典';
    accept.onclick = () => confirmSpeechLearnCandidate(item.id);
    meta.appendChild(accept);
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'ghost danger speech-glossary-del';
    dismiss.textContent = '忽略';
    dismiss.onclick = () => dismissSpeechLearnCandidate(item.id);
    meta.appendChild(dismiss);
    row.appendChild(main);
    row.appendChild(meta);
    box.appendChild(row);
  });
}
function loadSpeechLearnUI() {
  if (_speechLearnLoading) return _speechLearnLoading;
  _speechLearnLoading = (async () => {
    try {
      const r = await api('/api/stt/learn', {}, { method: 'GET' });
      if (r && r.ok && Array.isArray(r.candidates)) {
        _speechLearn = r.candidates;
        _speechLearnLoaded = true;
      }
    } catch (e) {
      _speechLearnLoaded = true;
    } finally {
      _speechLearnLoading = null;
      renderSpeechLearnUI();
    }
  })();
  return _speechLearnLoading;
}
function refreshSpeechLearnIfLoaded() {
  if (!_speechLearnLoaded) return null;
  return loadSpeechLearnUI();
}
async function confirmSpeechLearnCandidate(id) {
  try {
    const r = await api('/api/stt/learn', { id: id, action: 'accept' }, { method: 'POST' });
    if (!r || !r.ok) throw new Error((r && r.error) || '加入词典失败');
    if (Array.isArray(r.entries)) {
      _speechGlossary = r.entries;
      _speechGlossaryLoaded = true;
      renderSpeechGlossaryUI();
    }
    if (Array.isArray(r.candidates)) {
      _speechLearn = r.candidates;
      _speechLearnLoaded = true;
      renderSpeechLearnUI();
    }
    toast('已加入语音词典');
  } catch (e) {
    toastErr('加入语音词典', e);
  }
}
async function dismissSpeechLearnCandidate(id) {
  try {
    const r = await api('/api/stt/learn', { id: id, action: 'dismiss' }, { method: 'POST' });
    if (!r || !r.ok) throw new Error((r && r.error) || '忽略失败');
    if (Array.isArray(r.candidates)) {
      _speechLearn = r.candidates;
      _speechLearnLoaded = true;
      renderSpeechLearnUI();
    }
    toast('已忽略该候选');
  } catch (e) {
    toastErr('忽略候选', e);
  }
}
/* ============================================================
   Agent：会话开关与沙箱目录
   ============================================================ */
/* Agent 设置收进能力浮层的详情视图（composer-cap.js 控制开合）；这里只做状态同步。 */
/* 草案 / 首页还没有真实会话：Agent 开关先记在本地。
   发出第一条消息时 materializeDraft() 会把这份设置一起带进新会话。 */
function draftAgent() {
  if (!state.draftAgent) state.draftAgent = { enabled: false, sandbox: '' };
  return state.draftAgent;
}
const APPROVAL_LABEL = { ask: '手动审批', ai: '自动审批', full: '完全访问', custom: '自定义' };
/* 自定义审批：把 .gm/agent-rules.json 是否存在 / 有问题直接显示在详情页里。 */
let _rulesHintSeq = 0;
async function refreshAgentRulesHint() {
  const el = document.getElementById('agent-approval-hint');
  if (!el) return;
  const s = curSession();
  const ap = normApproval(s && s.approval_mode);
  if (ap !== 'custom') {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  const seq = ++_rulesHintSeq;
  let text = '';
  let cls = '';
  if (!s || !(s.sandbox || '')) {
    text = '未选择沙箱目录，无法读取 .gm/agent-rules.json；未命中规则时会照常询问。';
    cls = 'warn';
  } else {
    try {
      const r = await api('/api/agent/rules', { session_id: s.id });
      if (seq !== _rulesHintSeq) return;
      if (r && r.exists && !r.error) {
        text = '规则文件已生效：' + (r.path || '.gm/agent-rules.json');
      } else if (r && r.error) {
        text = '规则文件有问题：' + r.error + '；未命中规则时会照常询问。';
        cls = 'err';
      } else {
        text = '未找到 ' + ((r && r.path) || '.gm/agent-rules.json') + '；未命中规则时会照常询问。';
        cls = 'warn';
      }
    } catch (e) {
      if (seq !== _rulesHintSeq) return;
      text = '读取规则文件状态失败：' + e;
      cls = 'warn';
    }
  }
  if (seq !== _rulesHintSeq) return;
  el.classList.remove('hidden', 'warn', 'err');
  if (cls) el.classList.add(cls);
  el.textContent = text;
}
window.refreshAgentRulesHint = refreshAgentRulesHint;
function syncAgentUI() {
  const s = curSession();
  const draft = draftAgent();
  const on = s ? !!s.agent_enabled : !!draft.enabled;
  const btn = $('#btn-agent');
  if (btn) {
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  const agentCard = btn && btn.closest ? btn.closest('.cap-card') : null;
  if (agentCard) agentCard.classList.toggle('on', on);
  // 「详情」始终可用：Agent 关闭时也能预先选目录 / 改审批，保存到当前会话后开启生效
  const more = $('#btn-agent-more');
  if (more) more.classList.remove('hidden');
  const sandboxPath = s ? (s.sandbox || '') : (draft.sandbox || '');
  const sb = $('#btn-sandbox');
  if (sb) {
    sb.classList.remove('hidden');
    const nm = $('#sandbox-name');
    if (nm) nm.textContent = sandboxPath
      ? (sandboxPath.split(/[\\/]/).filter(Boolean).pop() || sandboxPath) : '选择目录';
    const sp = $('#sandbox-path-preview');
    if (sp) sp.textContent = sandboxPath || '点击选择沙箱目录';
    sb.title = sandboxPath ? ('沙箱：' + sandboxPath + '（点击更换）')
      : '选择 Agent 沙箱目录（未选时只能用绝对路径读取文件）';
  }
  // 只有已经选了目录才需要「清空」/「打开资源管理器」
  const sbClear = $('#btn-sandbox-clear');
  if (sbClear) sbClear.classList.toggle('hidden', !sandboxPath);
  const sbOpen = $('#btn-sandbox-open');
  if (sbOpen) {
    sbOpen.classList.toggle('hidden', !sandboxPath);
    sbOpen.title = sandboxPath
      ? ('在文件管理器中打开：' + sandboxPath) : '在文件管理器中打开沙箱目录';
  }
  const pathBtn = $('#btn-sandbox-path');
  if (pathBtn) pathBtn.classList.remove('hidden');
  const agentSub = $('#cap-agent-sub');
  const ap = normApproval(s && s.approval_mode);
  const name = sandboxPath.split(/[\\/]/).filter(Boolean).pop() || '';
  if (agentSub) {
    agentSub.classList.toggle('is-warn', on && !sandboxPath);
    agentSub.textContent = !on ? '当前会话 · 关闭'
      : (!sandboxPath ? '已开启 · 未选目录'
        : ('沙箱 · ' + name + ' · ' + (APPROVAL_LABEL[ap] || '自动审批')));
  }
  const offNote = $('#cap-agent-off-note');
  if (offNote) offNote.classList.toggle('hidden', on);
  // 写入审批档位：勾选当前生效的那一项
  document.querySelectorAll('#agent-menu .approve-opt').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === ap);
  });
  // 自动续跑：全局配置（不属于会话），两档：关闭 / 自动继续
  const acRaw = parseInt((state.config || {}).agent_auto_continue, 10);
  const acv = (Number.isFinite(acRaw) && acRaw === 0) ? 0 : -1;
  document.querySelectorAll('#cap-tray .continue-opt').forEach((b) => {
    b.classList.toggle('active', parseInt(b.dataset.continue, 10) === acv);
    b.onclick = () => setAutoContinue(parseInt(b.dataset.continue, 10) || 0);
  });
  // Agent 计划 / 验收：全局总开关；Agent 关闭时整组降权并提示「不生效」
  const planOn = (state.config || {}).agent_plan_enabled !== false;
  const acceptOn = (state.config || {}).agent_acceptance_enabled !== false;
  const policySummary = $('#cap-policy-summary');
  if (policySummary) {
    policySummary.textContent = (acv === 0 ? '关闭续跑' : '自动继续')
      + ' · 计划' + (planOn ? '开' : '关')
      + ' · 验收' + (acceptOn ? '开' : '关');
  }
  const planToggle = $('#cap-plan-toggle');
  if (planToggle) {
    planToggle.checked = planOn;
    planToggle.onchange = () => setAgentFlowToggle('agent_plan_enabled', planToggle.checked);
  }
  const acceptToggle = $('#cap-accept-toggle');
  if (acceptToggle) {
    acceptToggle.checked = acceptOn;
    acceptToggle.onchange = () => setAgentFlowToggle('agent_acceptance_enabled', acceptToggle.checked);
  }
  const flows = $('#cap-flows');
  if (flows) flows.classList.toggle('is-off', !on);
  const flowsNote = $('#cap-flows-note');
  if (flowsNote) {
    // 始终保留固定高度的一行说明，只切换文案，避免开 / 关 Agent 时浮层高度跳动
    flowsNote.classList.toggle('is-on', on);
    flowsNote.textContent = on
      ? 'Agent 已开启，以下策略立即生效'
      : '当前未开启 Agent，计划与验收只保存默认，不生效';
  }
  // 详情页可见时，自定义审批的规则文件提示跟着刷新
  const agentView = document.getElementById('cap-agent-view');
  if (agentView && !agentView.classList.contains('hidden')) refreshAgentRulesHint();
  if (window.uiCap && typeof window.uiCap.sync === 'function') window.uiCap.sync();
}
/* 自动续跑：模型想收尾但任务没做完 / 没声明完成时，由后端自动推它继续。
   配置只保留两档：0 = 关闭，-1 = 自动继续（默认无上限；手动停止 / 轮次 / 预算保护仍生效）。 */
async function setAutoContinue(n) {
  const raw = parseInt(n, 10);
  const v = raw === 0 ? 0 : -1;
  const cfg = Object.assign({}, state.config || {}, { agent_auto_continue: v });
  try {
    await api('/api/config', cfg);
  } catch (e) { toast('设置失败：' + e); return; }
  state.config = cfg;
  syncAgentUI();
  capFlash(v === 0 ? '已关闭自动续跑' : '自动续跑：自动继续');
}
/* Agent 计划 / 验收总开关：全局配置，立即写盘，下一轮对话生效。 */
async function setAgentFlowToggle(key, on) {
  const patch = { [key]: !!on };
  try {
    await api('/api/config', patch);
  } catch (e) { toast('设置失败：' + e); syncAgentUI(); return; }
  state.config = Object.assign({}, state.config || {}, patch);
  syncAgentUI();
  const s = curSession();
  const agentOn = s ? !!s.agent_enabled : !!draftAgent().enabled;
  if (!agentOn) { capFlash('已保存；开启 Agent 后生效'); return; }
  if (key === 'agent_plan_enabled') capFlash(on ? 'Agent 计划已开启' : 'Agent 计划已关闭');
  else capFlash(on ? 'Agent 验收已开启' : 'Agent 验收已关闭');
}
/* 能力开关的结果显示在「能力」浮层标题右侧，不再弹底部黑色 toast。 */
function capFlash(msg, kind) {
  if (window.uiCap && typeof window.uiCap.flash === 'function') {
    window.uiCap.flash(msg, kind || 'ok');
    return;
  }
  toast(msg, kind === 'error' ? 'error' : 'ok');
}
/* 写入审批档位：ask 手动 / ai 自动 / full 完全访问 / custom 自定义。
   默认 ai：只读与普通命令放行，安装 / 联网 / 改历史类才问。
   旧值 auto / always 语义就是自动审批；once 按手动处理。 */
const APPROVAL_ALIASES = { auto: 'ai', always: 'ai', once: 'ask' };
const APPROVAL_MODES = ['ask', 'ai', 'full', 'custom'];
function normApproval(mode) {
  const k = String(mode || '').trim().toLowerCase();
  const v = APPROVAL_ALIASES[k] || k;
  return APPROVAL_MODES.indexOf(v) >= 0 ? v : 'ai';
}
async function setApprovalMode(mode) {
  const s = curSession();
  if (!s) return;
  const m = normApproval(mode);
  try {
    const r = await api('/api/session/agent', { id: s.id, approval_mode: m });
    applySessions(r);
  } catch (e) { toast('设置失败：' + e); syncAgentUI(); return; }
  syncAgentUI();
  if (m === 'ask') capFlash('审批方式：手动审批');
  else if (m === 'ai') capFlash('审批方式：自动审批');
  else if (m === 'full') toast('完全访问：不拦截，命令白名单 / 内联执行 / 站点授权 / Git 提交策略都不再生效（仍限在沙箱内）');
  else {
    // 自定义：规则文件是否存在 / 有问题直接显示在详情页里，不用只靠 toast
    refreshAgentRulesHint();
    capFlash('审批方式：自定义');
  }
}
async function toggleAgent() {
  const s = curSession();
  if (!s) {
    // 首页 / 草案：先记在本地，等第一条消息落库时随会话一起创建
    const d = draftAgent();
    d.enabled = !d.enabled;
    syncAgentUI();
    if (d.enabled) {
      capFlash(d.sandbox ? '已开启 Agent（当前会话）' : '已开启 Agent · 请先选择目录');
    } else {
      capFlash('已关闭 Agent');
    }
    return;
  }
  const on = !s.agent_enabled;
  try {
    const r = await api('/api/session/agent', { id: s.id, agent_enabled: on });
    applySessions(r);
  } catch (e) { toast('切换 Agent 失败：' + e); return; }
  if (on) {
    // 不自动弹目录选择框：想先开着、稍后再选目录的用户不该被强行打断
    capFlash(!(s.sandbox || '')
      ? '已开启 Agent · 未选目录，请点「设置」选择目录'
      : '已开启 Agent');
  } else {
    capFlash('已关闭 Agent');
  }
  syncAgentUI();
}
// 正在等系统目录选择框返回（防重复触发，见下方注释）
let _pickerBusy = false;
async function pickSandbox() {
  // 同一次选择过程只允许一个请求在飞：服务端虽已加互斥，但前端不挡的话
  // 用户连点会连发几个请求，每个都会多一次 toast、也让"到底哪个窗口是新的"更混乱。
  if (_pickerBusy) { toast('已经有一个「选择目录」窗口开着，请先在它里面选或取消'); return; }
  _pickerBusy = true;
  const btn = $('#btn-sandbox');
  if (btn) btn.classList.add('busy');
  toast('请在弹出的窗口中选择目录…');
  try {
    const cur = curSession();
    const r = await api('/api/sandbox/pick', {
      initial: cur ? (cur.sandbox || '') : draftAgent().sandbox,
    });
    if (r && r.ok && r.path) {
      if (!cur) {
        // 草案：先记本地，建会话时一并写入
        draftAgent().sandbox = r.path;
        syncAgentUI();
        toast('沙箱已设为：' + r.path + '（新会话生效）');
        return r.path;
      }
      const res = await api('/api/session/agent', { id: state.sessions.current, sandbox: r.path });
      applySessions(res);
      syncAgentUI();
      toast('沙箱已设为：' + r.path);
      return r.path;
    } else if (r && r.busy) {
      toast('已经有一个「选择目录」窗口开着，请先在它里面选或取消');
      return '';
    } else {
      toast('未选择目录');
      return '';
    }
  } catch (e) { toast('选择目录失败：' + e); return ''; }
  finally {
    _pickerBusy = false;
    if (btn) btn.classList.remove('busy');
  }
}
/* 在文件管理器里打开当前会话的沙箱目录（与分组头的小按钮共用同一个接口） */
async function openSandboxFolder() {
  const s = curSession();
  const path = (s && s.sandbox) || '';
  if (!path) { toast('还没有选择沙箱目录', 'error'); return; }
  try {
    await api('/api/open/folder', { path: path });
  } catch (e) {
    toastErr('打开文件夹', e);
  }
}
// 手动输入 / 粘贴沙箱路径：不想在系统目录框里一层层点时用
async function pickSandboxPath() {
  const s = curSession();
  const raw = await appPrompt('输入或粘贴沙箱目录的绝对路径：',
    s ? (s.sandbox || '') : draftAgent().sandbox);
  if (raw === null) return;
  const path = raw.trim().replace(/^"(.*)"$/, '$1');
  if (!path) { toast('路径不能为空', 'error'); return; }
  try {
    const chk = await api('/api/sandbox/check', { path });
    if (!chk || !chk.ok || !chk.path) {
      toast('路径不存在或不是目录：' + path, 'error');
      return;
    }
    if (!s) {
      draftAgent().sandbox = chk.path;
      syncAgentUI();
      toast('沙箱已设为：' + chk.path + '（新会话生效）');
      return;
    }
    const res = await api('/api/session/agent', { id: s.id, sandbox: chk.path });
    applySessions(res);
    syncAgentUI();
    toast('沙箱已设为：' + chk.path);
  } catch (e) { toastErr('设置沙箱失败', e); }
}
/* 清空沙箱目录：回到「新对话未选目录」的状态。
   未选目录时仍可用绝对路径读取文件 / 看图；写入、删除、执行命令前要重新选目录。 */
async function clearSandbox() {
  const s = curSession();
  if (!s) {
    if (!draftAgent().sandbox) { toast('当前没有设置沙箱目录'); return; }
    draftAgent().sandbox = '';
    syncAgentUI();
    toast('已清空沙箱目录（新会话生效）');
    return;
  }
  if (!(s.sandbox || '')) { toast('当前没有设置沙箱目录'); return; }
  try {
    const res = await api('/api/session/agent', { id: s.id, sandbox: '' });
    applySessions(res);
  } catch (e) { toastErr('清空沙箱目录', e); return; }
  syncAgentUI();
  toast('已清空沙箱目录：现在只能用绝对路径读取文件；写入 / 执行命令前请重新选择');
}
/* ============================================================
   IDE / Solo 模式：以「当前会话沙箱」为根的工作区
   ============================================================ */
/* ============================================================
   设置入口绑定（原在 init.js 中）
   ------------------------------------------------------------
   放在本文件末尾，等 DOM 就绪后绑定入口与快捷键；
   这样设置相关的 DOM / 键盘逻辑集中在一处，不再和 init 的启动顺序耦合。
   ============================================================ */
(function bindSettingsEntry() {
  function bind() {
    const openBtn = document.querySelector('#btn-settings');
    if (openBtn) openBtn.onclick = () => { if (typeof openModal === 'function') openModal(); };
    const closeX = document.querySelector('#btn-close-modal');
    if (closeX) closeX.onclick = () => { if (typeof closeModal === 'function') closeModal(); };
    const cancel = document.querySelector('#btn-cancel');
    if (cancel) cancel.onclick = () => { if (typeof closeModal === 'function') closeModal(); };
    const save = document.querySelector('#btn-save');
    if (save) save.onclick = () => { if (typeof saveModal === 'function') saveModal(); };
    initSpeechGlossaryUI();
    // 设置搜索 / 保存校验 / 键盘处理在 settings 分组里按需加载；加载完成后由钩子调用
    // gmBindSettingsRuntime() 完成绑定，这里只在已经加载时兜底。
    if (typeof setupSettingsSearch === 'function') {
      setupSettingsSearch();
      if (typeof onSettingsKeydown === 'function') document.addEventListener('keydown', onSettingsKeydown, true);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
