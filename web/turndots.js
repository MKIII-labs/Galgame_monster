'use strict';
/* 对话大纲：聊天区左缘的时间线导轨。
   - 悬停刻度：浮出该条提问的预览气泡；
   - 点击刻度：跳回对应提问；
   - 悬停 / 点击触发按钮：展开大纲面板（键盘 ↑↓ 选择、Enter 跳转、Esc 关闭）；
   - 窄屏：触发按钮收成「大纲 x/y」胶囊，面板变成输入区上方的底部抽屉。
   分支入口不放在这里 —— 仍走消息悬浮菜单里的「创建分支」。 */
const TD_LIMIT = 16;
const tdState = { open: false, pinned: false, timer: null, active: -1, sel: -1 };
/* 压成一行可读预览：去掉代码块与 Markdown 标记，图片 / 附件给占位文案 */
function tdPreview(m) {
  let t = String((m && m.content) || '');
  t = t.replace(/```[\s\S]*?```/g, ' [代码] ')
       .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
       .replace(/[#>*`_~]/g, '')
       .replace(/\s+/g, ' ').trim();
  if (!t && m && (m.images || m.image)) t = '[图片]';
  if (!t && m && m.doc) t = '[附件] ' + (m.doc.name || '');
  return t || '（空消息）';
}
/* 全量提问索引：长会话前端只加载最近一窗消息，/api/session/outline 返回整段会话的
   轻量提问列表；和大纲面板共用同一份数据，跳转到任意旧提问也能直接定位。 */
const _tdOutline = { sid: '', sig: '', items: [], seq: 0, loadingSid: '', failedAt: 0, failedSig: '' };
let _tdListSig = '';
let _tdActiveTickEl = null;
let _tdActiveRowEl = null;
let _tdSelRowEl = null;
/* 全部用户提问；n 是「第几次提问」，idx 是消息下标（跳转用）。
   结果按会话指纹缓存：滚动时每帧都会调用，不能每帧对全部消息跑正则。 */
let _tdItemsCache = { sig: '', items: [] };
function tdOutlineSig(s) {
  if (!s || !s.id) return '';
  const msgs = Array.isArray(s.messages) ? s.messages : [];
  let lastUserAt = -1;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i] && msgs[i].role === 'user') { lastUserAt = i; break; }
  }
  const lastUser = lastUserAt >= 0 ? msgs[lastUserAt] : null;
  return [s.id, msgs.length, Number(s.msg_total) || 0, lastUserAt,
    lastUser ? String(lastUser.content || '').length : 0].join('|');
}
function tdOutlineFor(s) {
  return s && s.id && _tdOutline.sid === s.id && Array.isArray(_tdOutline.items) ? _tdOutline.items : null;
}
/* 本地是否真的每条消息都在（跳转到旧消息后 msg_loaded_start 会变成 0，但中间仍有空洞，不能当成全量）。 */
function tdHasAllMessages(s) {
  const msgs = Array.isArray(s.messages) ? s.messages : [];
  const total = Math.max(msgs.length, Number(s.msg_total) || 0);
  if (!total || msgs.length < total) return false;
  for (let i = 0; i < total; i += 1) {
    if (!msgs[i]) return false;
  }
  return true;
}
function tdEnsureOutline() {
  const s = typeof curSession === 'function' ? curSession() : null;
  if (!s || !s.id) return;
  if (typeof DRAFT_SID !== 'undefined' && s.id === DRAFT_SID) return;
  const msgs = Array.isArray(s.messages) ? s.messages : [];
  const total = Math.max(msgs.length, Number(s.msg_total) || 0);
  if (!total) return;
  if (tdHasAllMessages(s)) {
    // 本地已经全量加载：不需要远端索引，清掉旧会话残留（只清一次，避免每轮重建列表）
    if (_tdOutline.sid || _tdOutline.items.length) {
      _tdOutline.sid = '';
      _tdOutline.sig = '';
      _tdOutline.items = [];
      _tdOutline.seq += 1;
      _tdItemsCache = { sig: '', items: [] };
    }
    return;
  }
  const sig = tdOutlineSig(s);
  if (_tdOutline.sid === s.id && _tdOutline.sig === sig) return;
  if (_tdOutline.loadingSid === s.id) return;
  if (_tdOutline.failedSig === sig && Date.now() - _tdOutline.failedAt < 15000) return;
  _tdOutline.loadingSid = s.id;
  const sid = s.id;
  Promise.resolve(typeof api === 'function' ? api('/api/session/outline', { session_id: sid }) : null)
    .then((r) => {
      if (!r || !r.ok || !Array.isArray(r.items)) throw new Error('outline failed');
      const cur = typeof curSession === 'function' ? curSession() : null;
      if (!cur || cur.id !== sid) return;
      _tdOutline.sid = sid;
      _tdOutline.sig = sig;
      _tdOutline.items = r.items.map((it) => ({
        idx: Number(it && it.idx), n: Number(it && it.n) || 0, text: String((it && it.text) || '') || '（空消息）',
      })).filter((it) => Number.isFinite(it.idx) && it.idx >= 0);
      _tdOutline.seq += 1;
      _tdOutline.failedAt = 0;
      _tdOutline.failedSig = '';
      _tdItemsCache = { sig: '', items: [] };
      tdRender();
    })
    .catch(() => {
      _tdOutline.failedAt = Date.now();
      _tdOutline.failedSig = sig;
    })
    .finally(() => {
      if (_tdOutline.loadingSid === sid) _tdOutline.loadingSid = '';
      const cur = typeof curSession === 'function' ? curSession() : null;
      if (cur && cur.id === sid && _tdOutline.sid === sid && _tdOutline.sig !== tdOutlineSig(cur)) tdEnsureOutline();
    });
}
function tdItems() {
  const s = typeof curSession === 'function' ? curSession() : null;
  const msgs = (s && s.messages) || [];
  let lastUserAt = -1;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i] && msgs[i].role === 'user') { lastUserAt = i; break; }
  }
  const lastUser = lastUserAt >= 0 ? msgs[lastUserAt] : null;
  const outline = tdOutlineFor(s);
  const sig = [(s && s.id) || '', (s && s.updated_at) || 0, msgs.length, lastUserAt,
    // 补齐更早的消息时数组长度不变（前面本来就是 null 占位），只有起点会变；
    // 不把它算进指纹，跳转补载后列表还停在原来的条数，看起来就是「没刷新」。
    (s && Number(s.msg_loaded_start)) || 0, lastUser ? String(lastUser.content || '').length : 0,
    lastUser && lastUser.images ? 1 : 0, lastUser && lastUser.doc ? 1 : 0,
    outline ? 'o:' + _tdOutline.seq : 'o:0'].join('|');
  if (_tdItemsCache.sig === sig) return _tdItemsCache.items;
  // 只有补载到最前面时才知道全局第几条；否则编号会随加载窗口变化，宁可不显示
  const full = tdHasAllMessages(s);
  const local = [];
  msgs.forEach((m, idx) => {
    if (!m || m.role !== 'user') return;
    local.push({ idx: idx, n: full ? local.length + 1 : 0, text: tdPreview(m).slice(0, 300) });
  });
  let items = local;
  if (outline) {
    const byIdx = new Map();
    outline.forEach((it) => {
      const idx = Number(it.idx);
      if (!Number.isFinite(idx) || idx < 0) return;
      byIdx.set(idx, { idx, n: Number(it.n) || 0, text: String(it.text || '') || '（空消息）' });
    });
    local.forEach((it) => {
      const prev = byIdx.get(it.idx);
      byIdx.set(it.idx, { idx: it.idx, n: (prev && prev.n) ? prev.n : it.n, text: it.text });
    });
    items = Array.from(byIdx.values()).sort((a, b) => a.idx - b.idx);
    items.forEach((it, i) => { it.n = i + 1; });
  }
  _tdItemsCache = { sig: sig, items: items };
  return items;
}
function tdUpdateTriggerCur(idx) {
  const cur = $('#td-trigger-cur');
  if (!cur) return;
  const items = tdItems();
  if (!items.length) { cur.textContent = ''; return; }
  const pos = items.findIndex((it) => it.idx === idx);
  cur.textContent = pos >= 0 ? (pos + 1) + '/' + items.length : String(items.length);
}
function tdMarkActive(idx) {
  const key = String(idx);
  const tick = (idx >= 0 && $('#td-rail'))
    ? document.querySelector('#td-rail .td-tick[data-idx="' + key + '"]') : null;
  const row = (idx >= 0 && $('#td-list'))
    ? document.querySelector('#td-list .td-row[data-idx="' + key + '"]') : null;
  if (_tdActiveTickEl && _tdActiveTickEl !== tick) {
    _tdActiveTickEl.classList.remove('on');
    _tdActiveTickEl.removeAttribute('aria-current');
  }
  if (_tdActiveRowEl && _tdActiveRowEl !== row) {
    _tdActiveRowEl.classList.remove('active');
    _tdActiveRowEl.removeAttribute('aria-current');
  }
  if (tick) {
    tick.classList.add('on');
    tick.setAttribute('aria-current', 'true');
  }
  if (row) {
    row.classList.add('active');
    row.setAttribute('aria-current', 'true');
  }
  _tdActiveTickEl = tick || null;
  _tdActiveRowEl = row || null;
  tdUpdateTriggerCur(idx);
}
function tdMarkSel() {
  const row = tdState.sel >= 0
    ? document.querySelector('#td-list .td-row[data-idx="' + tdState.sel + '"]') : null;
  if (_tdSelRowEl && _tdSelRowEl !== row) {
    _tdSelRowEl.classList.remove('sel');
    _tdSelRowEl.tabIndex = -1;
  }
  if (row) {
    row.classList.add('sel');
    row.tabIndex = 0;
  }
  _tdSelRowEl = row || null;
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
  tdState.sel = pick;
  _tdJumpPin = pick;
  tdMarkActive(pick);
  tdMarkSel();
}
function tdReleaseJumpPin() {
  _tdJumpPin = -1;
}
/* 切会话：轨道 / 面板 / 缓存都换成新会话的，别让上一条会话的高亮与条数留在界面上。
   不在这里立刻重画 —— 紧随其后的 renderMessages 会带一次 turnDotsSync。 */
function tdSessionChanged() {
  tdState.active = -1;
  tdState.sel = -1;
  _tdJumpPin = -1;
  _tdItemsCache = { sig: '', items: [] };
  _tdOutline.sid = '';
  _tdOutline.sig = '';
  _tdOutline.items = [];
  _tdOutline.seq += 1;
  _tdOutline.loadingSid = '';
  _tdOutline.failedAt = 0;
  _tdOutline.failedSig = '';
  _tdListSig = '';
  _tdActiveTickEl = null;
  _tdActiveRowEl = null;
  _tdSelRowEl = null;
  _tdDotSig = '';
  const list = $('#td-list');
  if (list) list.innerHTML = '';
  tdOpen(false);
}
function tdRender() {
  const box = $('#turn-dots');
  const list = $('#td-list');
  if (!box || !list) return;
  const items = tdItems();
  const s = typeof curSession === 'function' ? curSession() : null;
  const full = Boolean(tdOutlineFor(s)) || tdHasAllMessages(s);
  box.classList.toggle('hidden', !items.length);
  if (!items.length) {
    if (tdState.open) tdOpen(false);
    list.innerHTML = '';
    _tdListSig = '';
    _tdActiveRowEl = null;
    _tdSelRowEl = null;
    _tdDotSig = '';
    tdSyncDots();
    return;
  }
  const cnt = $('#td-count');
  if (cnt) {
    cnt.textContent = full ? '共 ' + items.length + ' 条' : '最近 ' + items.length + ' 条';
  }
  if (tdState.open && !items.some((it) => it.idx === tdState.sel)) {
    tdState.sel = items.some((it) => it.idx === tdState.active) ? tdState.active : items[0].idx;
  }
  const panel = $('#td-panel');
  const panelOpen = tdState.open && panel && !panel.classList.contains('hidden');
  const pins = typeof qmarkList === 'function' ? qmarkList().map((m) => m.idx).join(',') : '';
  const last = items[items.length - 1];
  const listSig = [_tdOutline.seq, (s && s.id) || '',
    items.length, last ? last.idx + ':' + last.text.length : '', pins, full ? 1 : 0].join('|');
  // 面板收起时不建上千行 DOM；打开时再按当前索引一次性建好
  if (panelOpen && (_tdListSig !== listSig || list.childElementCount !== items.length)) {
    _tdListSig = listSig;
    const keepScroll = list.scrollTop;
    list.innerHTML = '';
    _tdActiveRowEl = null;
    _tdSelRowEl = null;
    const frag = document.createDocumentFragment();
    items.forEach((it) => {
      const pinned = typeof qmarkOf === 'function' && Boolean(qmarkOf(it.idx));
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'td-row' + (it.n ? '' : ' no-num') + (pinned ? ' pinned' : '');
      row.dataset.idx = String(it.idx);
      row.title = it.text;
      row.setAttribute('aria-label',
        (it.n ? '第 ' + it.n + ' 条提问：' : '提问：') + it.text.slice(0, 80) + (pinned ? '（已标记）' : ''));
      const no = document.createElement('span');
      no.className = 'td-no';
      no.textContent = it.n ? String(it.n) : '';
      const tx = document.createElement('span');
      tx.className = 'td-text';
      tx.textContent = it.text;
      row.appendChild(no);
      row.appendChild(tx);
      if (pinned) {
        const pin = document.createElement('span');
        pin.className = 'td-pin';
        pin.setAttribute('aria-hidden', 'true');
        pin.innerHTML = typeof icon === 'function' ? icon('pin') : '●';
        row.appendChild(pin);
      }
      row.onclick = () => tdGoto(it.idx);
      frag.appendChild(row);
    });
    list.appendChild(frag);
    list.scrollTop = keepScroll;
  }
  tdSyncDots();
}
/* 当前读到哪一条提问：以聊天可视区顶部那条为准。 */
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
/* 时间线覆盖整段对话，最多 TD_LIMIT 个刻度：问题多时以当前位置为中心取窗口，
   保证「当前」那个刻度一定在导轨上。 */
function tdDotWindow(active) {
  const items = tdItems();
  if (items.length <= TD_LIMIT) return items;
  let at = items.findIndex((it) => it.idx >= active);
  if (at < 0) at = items.length - 1;
  const half = Math.floor(TD_LIMIT / 2);
  const from = Math.max(0, Math.min(at - half, items.length - TD_LIMIT));
  return items.slice(from, from + TD_LIMIT);
}
function tdHoverAvailable() {
  return !(window.matchMedia
    && (matchMedia('(hover: none)').matches || matchMedia('(max-width: 900px)').matches));
}
let _tdPeekTimer = null;
function tdPeekShow(it, anchor) {
  if (!it || !anchor || !tdHoverAvailable()) return;
  const el = $('#td-peek');
  if (!el) return;
  clearTimeout(_tdPeekTimer);
  const no = $('#td-peek-no');
  const pin = $('#td-peek-pin');
  const tx = $('#td-peek-text');
  if (no) no.textContent = it.n ? '第 ' + it.n + ' 条提问' : '提问';
  const pinned = typeof qmarkOf === 'function' && Boolean(qmarkOf(it.idx));
  if (pin) {
    pin.classList.toggle('hidden', !pinned);
    pin.textContent = pinned ? '已标记' : '';
  }
  if (tx) tx.textContent = it.text.length > 240 ? it.text.slice(0, 240) + '…' : it.text;
  el.classList.remove('hidden');
  const r = anchor.getBoundingClientRect();
  const pw = el.offsetWidth || 280;
  const ph = el.offsetHeight || 80;
  let left = r.right + 12;
  if (left + pw > window.innerWidth - 12) left = r.left - pw - 12;
  left = Math.max(12, Math.min(left, window.innerWidth - pw - 12));
  const top = Math.max(12, Math.min(r.top + r.height / 2 - ph / 2, window.innerHeight - ph - 12));
  el.style.left = Math.round(left) + 'px';
  el.style.top = Math.round(top) + 'px';
}
function tdPeekHide() {
  clearTimeout(_tdPeekTimer);
  const el = $('#td-peek');
  if (el) el.classList.add('hidden');
}
function tdPeekHideSoon() {
  clearTimeout(_tdPeekTimer);
  _tdPeekTimer = setTimeout(tdPeekHide, 90);
}
let _tdDotSig = '';
function tdSyncDots() {
  const rail = $('#td-rail');
  if (!rail) return;
  const items = tdItems();
  if (!items.length) {
    if (rail.childElementCount) rail.innerHTML = '';
    _tdDotSig = '';
    tdMarkActive(-1);
    return;
  }
  const active = tdActiveIdx();
  if (_tdJumpPin >= 0) tdState.active = _tdJumpPin;   // 刚跳过：以目标为准
  else if (active >= 0) tdState.active = active;
  const picked = tdDotWindow(tdState.active);
  const pins = typeof qmarkList === 'function'
    ? new Set(qmarkList().map((m) => Number(m.idx))) : new Set();
  // 滚动时每帧只更新高亮；刻度集合没变就不重建 DOM，避免 hover 闪烁
  const sig = picked.map((it) => it.idx + ':' + it.text.length + ':' + (pins.has(it.idx) ? 'p' : '')).join(',');
  if (sig !== _tdDotSig) {
    tdPeekHide();
    _tdDotSig = sig;
    rail.innerHTML = '';
    picked.forEach((it) => {
      const pinned = pins.has(it.idx);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'td-tick' + (pinned ? ' pinned' : '');
      btn.dataset.idx = String(it.idx);
      btn.setAttribute('aria-label',
        (it.n ? '第 ' + it.n + ' 条提问' : '提问') + (pinned ? '（已标记）' : '') + '：' + it.text.slice(0, 60));
      const bar = document.createElement('span');
      bar.className = 'td-tick-bar';
      bar.setAttribute('aria-hidden', 'true');
      btn.appendChild(bar);
      btn.onclick = () => tdGoto(it.idx);
      btn.addEventListener('mouseenter', () => tdPeekShow(it, btn));
      btn.addEventListener('mouseleave', tdPeekHideSoon);
      btn.addEventListener('focus', () => tdPeekShow(it, btn));
      btn.addEventListener('blur', tdPeekHide);
      rail.appendChild(btn);
    });
  }
  tdMarkActive(tdState.active);
  tdMarkSel();
}
/* 目标不在当前渲染窗口、或还没从后端加载时，交给 ssFocusMessage 先补数据再定位；
   它不可用才退回 tdJump。 */
function tdGoto(idx) {
  const n = Number(idx);
  if (!Number.isFinite(n) || n < 0) return;
  // 先给即时反馈：补载 / 重排可能要几百毫秒，不给任何变化会像「点了没反应」。
  // 同步高亮目标刻度并收起面板，再去做真正的跳转。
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
  if (Number.isFinite(start) && idx < start && typeof renderMessages === 'function') renderMessages(idx, true);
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
  const topbar = document.querySelector('#app-topbar');
  // 内容区从窗口顶部开始排，顶栏是浮层：可用区域必须从顶栏下沿算起，
  // 否则面板会顶到窗口顶部（Electron 下还会被顶栏盖住标题栏）并拉成近乎整窗高。
  const topbarBottom = topbar ? Math.max(0, topbar.getBoundingClientRect().bottom) : 0;
  const upper = Math.max(colBox.top, topbarBottom) + 10;
  const avail = Math.max(160, compBox.top - 10 - upper);
  // 同时尊重 CSS 设定的 60vh 上限：长会话的列表再长也不把面板撑成整屏
  const maxH = Math.max(160, Math.min(Math.round(avail), Math.round(window.innerHeight * 0.6)));
  panel.style.maxHeight = maxH + 'px';
  const pw = panel.offsetWidth || 300;
  const left = Math.max(12, Math.min(dotsBox.right + 8, window.innerWidth - pw - 12));
  panel.style.left = Math.round(left) + 'px';
  panel.style.top = Math.round(upper + avail / 2) + 'px';
}
function tdOpen(on, pin) {
  const panel = $('#td-panel');
  if (!panel) return;
  const trigger = $('#td-trigger');
  if (on) {
    clearTimeout(tdState.timer);
    const wasOpen = tdState.open;
    const items = tdItems();
    if (!items.length) return;
    if (!wasOpen) tdEnsureOutline();
    tdState.open = true;
    tdState.pinned = pin === true;
    if (tdState.pinned) tdPeekHide();
    panel.classList.remove('hidden');
    if (trigger) trigger.setAttribute('aria-expanded', 'true');
    if (!wasOpen || !items.some((it) => it.idx === tdState.sel)) {
      tdState.sel = items.some((it) => it.idx === tdState.active) ? tdState.active : items[0].idx;
    }
    tdRender();
    tdFit();
    // 打开时把选中的那条滚到面板中间，而不是永远停在最新一条
    const list = $('#td-list');
    const row = list && list.querySelector('.td-row[data-idx="' + tdState.sel + '"]');
    if (list && row) {
      const rr = row.getBoundingClientRect();
      const lr = list.getBoundingClientRect();
      list.scrollTop += (rr.top - lr.top) - (lr.height - rr.height) / 2;
    }
    if (tdState.pinned && row) {
      try { row.focus({ preventScroll: true }); } catch (e) { row.focus(); }
    }
    tdSyncDots();
  } else {
    clearTimeout(tdState.timer);
    const activeEl = document.activeElement;
    const focusInside = activeEl && panel.contains(activeEl);
    tdState.open = false;
    tdState.pinned = false;
    panel.classList.add('hidden');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    tdPeekHide();
    if (focusInside && trigger) {
      try { trigger.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
    }
  }
}
function tdCloseSoon() {
  clearTimeout(tdState.timer);
  if (tdState.pinned) return;
  tdState.timer = setTimeout(() => { if (!tdState.pinned && tdState.open) tdOpen(false); }, 160);
}
function tdSelect(idx) {
  const list = $('#td-list');
  const row = list && list.querySelector('.td-row[data-idx="' + idx + '"]');
  if (!list || !row) return;
  tdState.sel = idx;
  tdMarkSel();
  try { row.focus({ preventScroll: true }); } catch (e) { row.focus(); }
  const rr = row.getBoundingClientRect();
  const lr = list.getBoundingClientRect();
  if (rr.top < lr.top) list.scrollTop += rr.top - lr.top - 6;
  else if (rr.bottom > lr.bottom) list.scrollTop += rr.bottom - lr.bottom + 6;
}
function tdOnKeydown(e) {
  if (e.key === 'Escape') {
    if (tdState.open) { e.preventDefault(); tdOpen(false); return; }
    tdPeekHide();
    return;
  }
  if (!tdState.open) return;
  const t = e.target;
  if (t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]')) return;
  const panel = $('#td-panel');
  const box = $('#turn-dots');
  const inside = t instanceof Node && ((panel && panel.contains(t)) || (box && box.contains(t)));
  if (!tdState.pinned && !inside) return;
  const items = tdItems();
  if (!items.length) return;
  let pos = items.findIndex((it) => it.idx === tdState.sel);
  if (pos < 0) pos = items.findIndex((it) => it.idx === tdState.active);
  if (pos < 0) pos = 0;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const next = Math.max(0, Math.min(items.length - 1, pos + (e.key === 'ArrowDown' ? 1 : -1)));
    tdSelect(items[next].idx);
  } else if (e.key === 'Home') {
    e.preventDefault();
    tdSelect(items[0].idx);
  } else if (e.key === 'End') {
    e.preventDefault();
    tdSelect(items[items.length - 1].idx);
  } else if (e.key === 'Enter') {
    // 行按钮原生 click 在部分环境 / 焦点不在行上时不可靠：统一在这里 Enter 跳转
    e.preventDefault();
    tdGoto(items[pos].idx);
  }
}
/* 供 chat.js 在每次重排消息后调用 */
function turnDotsSync() {
  tdEnsureOutline();
  tdRender();
  qmarksRender();
}
/* ============================================================
   提问标记：给关键提问起名，Solo 模式右侧一个标记一个悬浮按钮。
   数据存在会话的 qmarks 里（服务端持久化），按钮点击复用 tdJump；
   大纲面板与时间线会同步显示已标记项。
   ============================================================ */
function qmarkOf(idx) {
  const s = typeof curSession === 'function' ? curSession() : null;
  const list = (s && s.qmarks) || [];
  const want = Number(idx);
  return list.find((m) => Number(m && m.idx) === want) || null;
}
function qmarkList() {
  const s = typeof curSession === 'function' ? curSession() : null;
  return ((s && s.qmarks) || []).filter((m) => m && Number.isFinite(Number(m.idx)))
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
    if (tdState.open) tdRender(); else tdSyncDots();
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
  }
  if (panelEl) {
    panelEl.addEventListener('mouseenter', () => clearTimeout(tdState.timer));
    panelEl.addEventListener('mouseleave', tdCloseSoon);
  }
  const trigger = $('#td-trigger');
  if (trigger) {
    // 桌面：悬停图标展开（未固定），点击固定；触屏没有 hover，直接点击展开
    trigger.addEventListener('mouseenter', () => {
      if (tdState.pinned || !tdHoverAvailable()) return;
      clearTimeout(tdState.timer);
      if (!tdState.open) tdOpen(true, false);
    });
    trigger.addEventListener('mouseleave', tdCloseSoon);
    trigger.addEventListener('click', () => {
      if (tdState.open && tdState.pinned) tdOpen(false);
      else tdOpen(true, true);
    });
  }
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
  window.addEventListener('resize', () => {
    tdPeekHide();
    if (tdState.open) tdFit();
  });
  const list = $('#td-list');
  if (list) {
    let raf = 0;
    list.addEventListener('scroll', () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; tdSyncDots(); });
    });
    list.addEventListener('focusin', (e) => {
      const t = e.target;
      const row = t && t.closest ? t.closest('.td-row') : null;
      if (!row) return;
      const idx = Number(row.dataset.idx);
      if (Number.isFinite(idx) && idx !== tdState.sel) {
        tdState.sel = idx;
        tdMarkSel();
      }
    });
  }
  // 聊天区滚动：高亮跟着「当前读到的那条提问」走（这是导轨的主语义）
  const chat = $('#chat');
  if (chat) {
    let raf2 = 0;
    chat.addEventListener('scroll', () => {
      tdPeekHide();
      if (raf2) return;
      raf2 = requestAnimationFrame(() => { raf2 = 0; tdSyncDots(); });
    }, { passive: true });
    // 用户自己滚动 / 按键 / 点选之后，就把「跳转目标」交还给滚动推算
    ['wheel', 'touchmove', 'mousedown', 'keydown'].forEach((evt) => {
      chat.addEventListener(evt, tdReleaseJumpPin, { passive: true });
    });
  }
  document.addEventListener('keydown', tdOnKeydown);
}
bindTurnDots();
