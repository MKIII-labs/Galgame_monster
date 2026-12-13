'use strict';

/* 对话记录：聊天区左缘的悬浮圆点导轨。
   悬停展开「最近 12 条提问」，点一条跳回原处。
   分支入口不放在这里 —— 仍走消息悬浮菜单里的「创建分支」。 */

const TD_LIMIT = 12;
const tdState = { open: false, timer: null, active: -1 };

/* 压成一行可读预览：去掉代码块与 Markdown 标记，图片 / 附件给占位文案 */
function tdPreview(m) {
  let t = String((m && m.content) || '');
  t = t.replace(/```[\s\S]*?```/g, ' [代码] ')
       .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]')
       .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
       .replace(/[#>*`_~]/g, '')
       .replace(/\s+/g, ' ')
       .trim();
  if (!t && m && (m.images || m.image)) t = '[图片]';
  if (!t && m && m.doc) t = '[附件] ' + (m.doc.name || '');
  return t || '（空消息）';
}

/* 全部用户提问；n 是「第几次提问」，idx 是消息下标（跳转用）。
   面板一次只显示约 12 条，但数据是全量的 —— 往上滑能一直看到第一条。
   结果按会话指纹缓存：滚动时每帧都会调用，不能每帧对全部消息跑正则。 */
let _tdItemsCache = { sig: '', items: [] };

function tdItems() {
  const s = typeof curSession === 'function' ? curSession() : null;
  const msgs = (s && s.messages) || [];
  let lastUserAt = -1;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i] && msgs[i].role === 'user') { lastUserAt = i; break; }
  }
  const lastUser = lastUserAt >= 0 ? msgs[lastUserAt] : null;
  const sig = [
    (s && s.id) || '', (s && s.updated_at) || 0, msgs.length, lastUserAt,
    // 补齐更早的消息时数组长度不变（前面本来就是 null 占位），只有起点会变；
    // 不把它算进指纹，跳转补载后列表还停在原来的条数，看起来就是「没刷新」。
    (s && Number(s.msg_loaded_start)) || 0,
    lastUser ? String(lastUser.content || '').length : 0,
    lastUser && lastUser.images ? 1 : 0, lastUser && lastUser.doc ? 1 : 0,
  ].join('|');
  if (_tdItemsCache.sig === sig) return _tdItemsCache.items;
  // 只有补载到最前面时才知道全局第几条；否则编号会随加载窗口变化，宁可不显示
  const full = (Number(s && s.msg_loaded_start) || 0) === 0;
  const all = [];
  msgs.forEach((m, idx) => {
    if (!m || m.role !== 'user') return;
    all.push({ idx: idx, n: full ? all.length + 1 : 0, text: tdPreview(m) });
  });
  _tdItemsCache = { sig: sig, items: all };
  return all;
}

function tdMarkActive(idx) {
  $$('#td-rail .td-dot').forEach((el) => {
    el.classList.toggle('on', el.dataset.idx === String(idx));
  });
  $$('#td-list .td-row').forEach((el) => {
    el.classList.toggle('active', el.dataset.idx === String(idx));
  });
}

/* 跳转后把「当前提问」直接指到目标那条。
   导轨平时按「视口顶部那条提问」推算高亮，但跳转是用户明确表达意图：
   目标消息可能被居中（短消息）或目标上方还压着上一条，按滚动位置算会停在
   上一条上，看起来就像「点了没反应 / 高亮没更新」。这里先钉住目标，
   等用户自己滚动 / 按键后再交还给滚动推算。 */
let _tdJumpPin = -1;

function tdMarkJumpTarget(idx) {
  const n = Number(idx);
  if (!Number.isFinite(n) || n < 0) return;
  // 通知 / 知识库回链可能落在 AI 回复上：取「该条之前最近的一次提问」，
  // 否则高亮会指向一个不在提问列表里的下标（等于没有高亮）。
  const items = tdItems();
  let pick = n;
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].idx > n) break;
    pick = items[i].idx;
  }
  tdState.active = pick;
  _tdJumpPin = pick;
  tdMarkActive(pick);
}

function tdReleaseJumpPin() {
  _tdJumpPin = -1;
}

/* 切会话：轨道 / 面板 / 缓存都换成新会话的，别让上一条会话的高亮与条数留在界面上。
   不在这里立刻重画 —— 紧随其后的 renderMessages 会带一次 turnDotsSync。 */
function tdSessionChanged() {
  tdState.active = -1;
  _tdJumpPin = -1;
  _tdItemsCache = { sig: '', items: [] };
  _tdDotSig = '';
  tdOpen(false);
}

function tdRender() {
  const box = $('#turn-dots');
  const list = $('#td-list');
  if (!box || !list) return;
  const items = tdItems();
  const s = typeof curSession === 'function' ? curSession() : null;
  const full = (Number(s && s.msg_loaded_start) || 0) === 0;
  box.classList.toggle('hidden', !items.length);
  const cnt = $('#td-count');
  if (cnt) {
    cnt.textContent = items.length
      ? (full ? items.length + ' 条' : '最近 ' + items.length + ' 条')
      : '';
  }
  list.innerHTML = '';
  items.forEach((it) => {
    const row = document.createElement('div');
    row.className = 'td-row' + (it.n ? '' : ' no-num');
    row.dataset.idx = String(it.idx);
    const label = (it.n ? '第 ' + it.n + ' 条：' : '提问：') + it.text.slice(0, 40);
    row.dataset.tip = label;
    row.title = it.text;
    const no = document.createElement('span');
    no.className = 'td-no';
    no.textContent = it.n ? String(it.n) : '';
    const tx = document.createElement('span');
    tx.className = 'td-text';
    tx.textContent = it.text;
    row.appendChild(no);
    row.appendChild(tx);
    row.onclick = () => tdGoto(it.idx);
    if (typeof makeClickable === 'function') {
      makeClickable(row, () => tdGoto(it.idx),
        (it.n ? '第 ' + it.n + ' 条提问：' : '提问：') + it.text.slice(0, 20));
    }
    list.appendChild(row);
  });
  if (tdState.active >= 0) tdMarkActive(tdState.active);
  _tdDotSig = '';                 // 消息集合可能变了，导轨下一帧重建
  tdSyncDots();
}

/* 当前读到哪一条提问：以聊天可视区顶部那条为准。
   以前这里只认「最后一次点击 / 悬停」，滚走之后高亮还停在旧位置，
   看起来就像特效跟错了地方。 */
function tdActiveIdx() {
  const chat = $('#chat');
  if (!chat) return -1;
  const box = chat.getBoundingClientRect();
  const line = box.top + Math.min(48, box.height * 0.18);
  const rows = chat.querySelectorAll('.msg.user[data-idx]');
  if (!rows.length) return -1;
  const idxOf = (el) => Number(el.dataset.idx);
  const first = idxOf(rows[0]);
  if (!Number.isFinite(first)) return -1;
  // 消息行按文档顺序从上到下排列：二分找「最后一个 top <= line」，
  // 避免每帧对几百行逐个 getBoundingClientRect 造成强制布局。
  let lo = 0;
  let hi = rows.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].getBoundingClientRect().top <= line) {
      hit = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (hit < 0) return first;
  const i = idxOf(rows[hit]);
  return Number.isFinite(i) ? i : first;
}

/* 圆点覆盖整段对话，最多 TD_LIMIT 个：问题多时以当前位置为中心取窗口，
   保证「当前」那个点一定在导轨上。 */
function tdDotWindow(active) {
  const items = tdItems();
  if (items.length <= TD_LIMIT) return items;
  let at = items.findIndex((it) => it.idx >= active);
  if (at < 0) at = items.length - 1;
  const half = Math.floor(TD_LIMIT / 2);
  const from = Math.max(0, Math.min(at - half, items.length - TD_LIMIT));
  return items.slice(from, from + TD_LIMIT);
}

let _tdDotSig = '';

function tdSyncDots() {
  const rail = $('#td-rail');
  if (!rail) return;
  const active = tdActiveIdx();
  if (_tdJumpPin >= 0) tdState.active = _tdJumpPin;   // 刚跳过：以目标为准
  else if (active >= 0) tdState.active = active;
  const picked = tdDotWindow(tdState.active);
  // 滚动时每帧只更新高亮；圆点集合没变就不重建 DOM，避免 hover 闪烁
  const sig = picked.map((it) => it.idx + ':' + it.text.length).join(',');
  if (sig !== _tdDotSig) {
    _tdDotSig = sig;
    rail.innerHTML = '';
    picked.forEach((it) => {
      const dot = document.createElement('span');
      dot.className = 'td-dot';
      dot.dataset.idx = String(it.idx);
      dot.title = (it.n ? '第 ' + it.n + ' 条：' : '提问：') + it.text.slice(0, 40);
      dot.onclick = () => tdGoto(it.idx);
      rail.appendChild(dot);
    });
  }
  tdMarkActive(tdState.active);
}

/* 目标不在当前渲染窗口、或还没从后端加载时，交给 ssFocusMessage 先补数据再定位；
   它不可用才退回 tdJump。 */
function tdGoto(idx) {
  const n = Number(idx);
  if (!Number.isFinite(n) || n < 0) return;
  // 先给即时反馈：补载 / 重排可能要几百毫秒，不给任何变化会像「点了没反应」。
  // 同步高亮目标圆点并收起面板，再去做真正的跳转。
  tdMarkJumpTarget(n);
  tdOpen(false);
  if (typeof ssFocusMessage === 'function') {
    ssFocusMessage(n).catch(() => tdJump(n));
    return;
  }
  tdJump(n);
}

/* 跳到某条消息：以目标为第一行开窗重排（比整段插到最前面稳，也更快），
   然后顶部对齐 —— 单条消息可能高达数千像素，居中会落在正文中间。 */
function tdJump(idx) {
  const chat = $('#chat');
  if (!chat) return;
  const start = Number(chat.dataset.start);
  if (Number.isFinite(start) && idx < start && typeof renderMessages === 'function') {
    renderMessages(idx, true);
  }
  const row = chat.querySelector('.msg[data-idx="' + idx + '"]');
  if (!row) {
    toast('找不到这条消息，可能已被撤回', 'error');
    return;
  }
  try { row.scrollIntoView({ block: 'start', behavior: 'auto' }); }
  catch (e) { row.scrollIntoView(true); }
  row.classList.remove('jump-hit');
  void row.offsetWidth;                    // 强制重排，否则连续点同一行不会重新触发描边
  row.classList.add('jump-hit');
  setTimeout(() => row.classList.remove('jump-hit'), 900);
  tdMarkJumpTarget(idx);      // 与 ssFocusMessage 一致：跳转目标就是「当前提问」
  tdOpen(false);
}

/* 面板在「聊天列去掉输入区」的剩余高度里垂直居中：
   直接用 50% 会按整列算，窄窗口输入区高时面板底部会压到输入框。 */
function tdFit() {
  const panel = $('#td-panel');
  const col = document.querySelector('.chat-col');
  const comp = document.querySelector('.composer');
  const dots = $('#turn-dots');
  if (!panel || !col || !comp || !dots) return;
  // 窄屏走 CSS 的贴底抽屉定位，内联的 top / left / maxHeight 会让它失效
  if (window.matchMedia && matchMedia('(max-width: 900px)').matches) {
    panel.style.top = '';
    panel.style.left = '';
    panel.style.maxHeight = '';
    // 贴底但要停在输入区上方：固定 bottom:12 会把输入框整个盖住
    const compTop = comp.getBoundingClientRect().top;
    panel.style.bottom = Math.max(12, Math.round(window.innerHeight - compTop + 8)) + 'px';
    return;
  }
  panel.style.bottom = '';
  const colBox = col.getBoundingClientRect();
  const compBox = comp.getBoundingClientRect();
  const dotsBox = dots.getBoundingClientRect();
  const avail = Math.max(160, compBox.top - colBox.top - 12);
  panel.style.maxHeight = Math.round(avail) + 'px';
  panel.style.left = Math.round(dotsBox.right + 4) + 'px';
  panel.style.top = Math.round(colBox.top + avail / 2) + 'px';
}

function tdOpen(on) {
  const panel = $('#td-panel');
  if (!panel) return;
  tdState.open = !!on;
  panel.classList.toggle('hidden', !tdState.open);
  if (tdState.open) {
    tdRender();
    tdFit();
    // 打开时把「当前读到的那条」滚到面板中间，而不是永远停在最新一条
    const list = $('#td-list');
    const act = list && list.querySelector('.td-row[data-idx="' + tdState.active + '"]');
    if (list && act) {
      list.scrollTop = Math.max(0, act.offsetTop - list.clientHeight / 2 + act.offsetHeight / 2);
    } else if (list) {
      list.scrollTop = list.scrollHeight;
    }
    tdSyncDots();
  }
}

/* 供 chat.js 在每次重排消息后调用 */
function turnDotsSync() {
  tdRender();
  qmarksRender();
}

/* ============================================================
   提问标记：给关键提问起名，Solo 模式右侧一个标记一个悬浮按钮。
   数据存在会话的 qmarks 里（服务端持久化），按钮点击复用 tdJump。
   ============================================================ */

function qmarkOf(idx) {
  const s = typeof curSession === 'function' ? curSession() : null;
  const list = (s && s.qmarks) || [];
  const want = Number(idx);
  return list.find((m) => Number(m && m.idx) === want) || null;
}

function qmarkList() {
  const s = typeof curSession === 'function' ? curSession() : null;
  return ((s && s.qmarks) || [])
    .filter((m) => m && Number.isFinite(Number(m.idx)))
    .map((m) => ({ idx: Number(m.idx), label: String(m.label || ''), text: String(m.text || '') }))
    .sort((a, b) => a.idx - b.idx);
}

function qmarksRender() {
  const box = $('#qmarks');
  if (!box) return;
  const items = qmarkList();
  box.innerHTML = '';
  box.classList.toggle('hidden', !items.length);
  items.forEach((it) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qmark-btn';
    btn.dataset.idx = String(it.idx);
    btn.title = (it.label || '提问标记') + (it.text ? '：' + it.text : '')
      + '\n单击跳转，右键改名 / 删除';
    btn.innerHTML = (typeof icon === 'function' ? icon('pin') : '')
      + '<span class="qmark-label"></span>';
    btn.querySelector('.qmark-label').textContent = it.label || ('标记 ' + (it.idx + 1));
    btn.onclick = () => qmarkJump(it.idx);
    btn.oncontextmenu = (e) => { e.preventDefault(); qmarkEdit(it.idx); };
    box.appendChild(btn);
  });
}

/* 跳转优先用 ssFocusMessage：它会先把目标之前的消息分页补回来，
   再定位 / 高亮；tdJump 只适合「已经在当前渲染窗口里」的索引。 */
function qmarkJump(idx) {
  if (typeof ssFocusMessage === 'function') {
    ssFocusMessage(idx).catch(() => tdJump(idx));
    return;
  }
  tdJump(idx);
}

function syncQmarkBtn(idx) {
  const row = document.querySelector('.msg[data-idx="' + idx + '"]');
  const btn = row && row.querySelector('.msg-act[data-qmark]');
  if (btn) btn.classList.toggle('act-on', !!qmarkOf(idx));
}

/* 消息悬浮菜单 / 悬浮按钮右键共用：留空 = 删除标记 */
async function qmarkEdit(idx) {
  const s = typeof curSession === 'function' ? curSession() : null;
  const cur = qmarkOf(idx);
  const m = s && s.messages && s.messages[idx];
  // 老标记的消息可能还没被分页加载（messages[idx] 是空位）：已有标记的改名 /
  // 删除只依赖 qmark 本身，不能因为消息不在当前窗口就拒绝；只有新建标记才要求
  // 当前消息是用户提问。
  if (!cur && (!m || m.role !== 'user')) { toast('只能标记用户提问', 'error'); return; }
  const preview = (cur && cur.text
    ? String(cur.text)
    : (m && typeof tdPreview === 'function' ? tdPreview(m) : String(m && m.content || ''))
  ).slice(0, 18);
  const promptText = cur
    ? '重命名这个标记（留空 = 删除标记）'
    : '给这次提问起个名字（会显示在右侧悬浮按钮上）';
  let val;
  try {
    val = await appPrompt(promptText, cur ? cur.label : preview);
  } catch (e) {
    toast('无法打开输入框', 'error');
    return;
  }
  if (val === null) return;                       // 取消
  const label = String(val).trim().slice(0, 40);
  if (!label && !cur) return;                     // 新建时留空：什么都不做
  await qmarkSave(idx, label, preview);
}

async function qmarkSave(idx, label, preview) {
  const s = typeof curSession === 'function' ? curSession() : null;
  if (!s) return;
  try {
    const r = await api('/api/session/qmark', {
      id: s.id, idx: idx, label: label, text: preview,
    });
    if (!r || !r.ok) throw new Error((r && r.error) || '保存失败');
    if (r.sessions) applySessionsPayload(r.sessions);
    qmarksRender();
    syncQmarkBtn(idx);
    toast(label ? '已标记：' + label : '已取消标记', 'success');
  } catch (e) {
    toast('标记失败：' + (e.message || e), 'error');
  }
}

function bindTurnDots() {
  const box = $('#turn-dots');
  if (!box) return;
  // 面板挂到 body：导轨自身带 transform，fixed 子元素会被它当作包含块，
  // 窄屏的左右贴边就只剩导轨宽度（实测只有 6px）。
  const panelEl = $('#td-panel');
  if (panelEl && panelEl.parentElement !== document.body) {
    document.body.appendChild(panelEl);
    panelEl.addEventListener('mouseenter', () => clearTimeout(tdState.timer));
    panelEl.addEventListener('mouseleave', () => {
      clearTimeout(tdState.timer);
      tdState.timer = setTimeout(() => tdOpen(false), 160);
    });
  }
  box.addEventListener('mouseenter', () => {
    clearTimeout(tdState.timer);
    tdOpen(true);
  });
  box.addEventListener('mouseleave', () => {
    clearTimeout(tdState.timer);
    tdState.timer = setTimeout(() => tdOpen(false), 160);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && tdState.open) tdOpen(false);
  });
  // 触屏 / 窄窗没有 hover：点面板外或关闭按钮都能收起
  const close = $('#td-close');
  if (close) close.addEventListener('click', () => tdOpen(false));
  document.addEventListener('pointerdown', (e) => {
    if (!tdState.open) return;
    const panel = $('#td-panel');
    const t = e.target;
    if (panel && t instanceof Node && panel.contains(t)) return;
    if (t instanceof Node && box.contains(t)) return;
    tdOpen(false);
  });
  window.addEventListener('resize', () => { if (tdState.open) tdFit(); });
  // 列表往上滑时圆点跟着换：用 rAF 合并同一帧里的多次 scroll
  const list = $('#td-list');
  if (list) {
    let raf = 0;
    list.addEventListener('scroll', () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; tdSyncDots(); });
    });
  }
  // 聊天区滚动：高亮跟着「当前读到的那条提问」走（这是导轨的主语义）
  const chat = $('#chat');
  if (chat) {
    let raf2 = 0;
    chat.addEventListener('scroll', () => {
      if (raf2) return;
      raf2 = requestAnimationFrame(() => { raf2 = 0; tdSyncDots(); });
    }, { passive: true });
    // 用户自己滚动 / 按键 / 点选之后，就把「跳转目标」交还给滚动推算
    ['wheel', 'touchmove', 'mousedown', 'keydown'].forEach((evt) => {
      chat.addEventListener(evt, tdReleaseJumpPin, { passive: true });
    });
  }
}

bindTurnDots();
