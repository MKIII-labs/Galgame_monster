'use strict';
/* ============================================================
   UX-21 桌面端「在桌面继续」交接
   ------------------------------------------------------------
   手机端点「在桌面继续」或输入草稿时，会把最近会话 / 未发送草稿 /
   待处理状态写到本机后端 /api/mobile/handoff；桌面端在这里轮询并展示接续条：
   - 点「在桌面继续」：切到对应会话，把手机端草稿恢复到输入区（不覆盖电脑已有草稿）；
   - 点忽略：记录该次交接时间戳并清除服务端交接，不再重复提示；
   - 只在最近 24 小时内的交接才提示，接口失败时静默等待下次轮询。
   ============================================================ */
(function () {
  const POLL_MS = 20000;
  const DISMISS_KEY = 'gm.handoff.dismissed.v1';
  let current = null;
  let lastKey = '';
  let timer = 0;

  function byId(id) { return document.getElementById(id); }
  function dismissedAt() {
    try { return Number(localStorage.getItem(DISMISS_KEY)) || 0; } catch (e) { return 0; }
  }
  function setDismissed(ts) {
    try { localStorage.setItem(DISMISS_KEY, String(Number(ts) || 0)); } catch (e) { /* 忽略 */ }
  }
  function hideBar() {
    const b = byId('handoff-bar');
    if (b) b.classList.add('hidden');
  }
  /* 先写草稿再切会话：selectSession 会调用 loadComposerDraft 把文字放进输入框。
     若电脑上同一会话已有不同草稿，保留电脑端内容，避免覆盖未保存的编辑。 */
  function applyDraft(sid, draft) {
    if (!sid || !draft) return 'none';
    if (typeof state === 'undefined' || !state) return 'none';
    if (!state.composerDrafts || typeof state.composerDrafts !== 'object') state.composerDrafts = {};
    const cur = state.composerDrafts[sid] || null;
    const curText = cur && cur.text ? String(cur.text) : '';
    if (curText.trim() && curText.trim() !== String(draft).trim()) {
      if (typeof toast === 'function') toast('电脑上这个会话已有草稿，已保留原草稿（手机端草稿未覆盖）');
      return 'kept';
    }
    state.composerDrafts[sid] = Object.assign({
      images: [], image: null, docs: [], pastes: [], quotes: [], refs: [],
    }, cur || {}, { text: String(draft) });
    if (typeof loadComposerDraft === 'function' && state.sessions && state.sessions.current === sid) {
      try { loadComposerDraft(sid); } catch (e) { /* 输入框未就绪时由切会话加载 */ }
    }
    return 'applied';
  }
  async function clearServer() {
    try { await api('/api/mobile/handoff', { op: 'clear' }); } catch (e) { /* 忽略 */ }
    current = null;
    lastKey = '';
  }
  async function continueOnDesktop(h) {
    if (!h || !h.session_id) return;
    const draft = String(h.draft || '');
    const applied = draft ? applyDraft(h.session_id, draft) : 'none';
    try {
      if (typeof notifyJump === 'function') await notifyJump({ sessionId: h.session_id });
      else if (typeof selectSession === 'function') await selectSession(h.session_id);
    } catch (e) {
      if (typeof toast === 'function') toast('打开会话失败：' + ((e && e.message) || e), 'error');
    }
    if (applied === 'applied' && typeof toast === 'function') {
      toast(draft.length > 60 ? ('已恢复手机端的草稿（' + draft.length + ' 字）') : '已恢复手机端的草稿');
    }
    hideBar();
    await clearServer();
  }
  function render(h) {
    const b = byId('handoff-bar');
    if (!b) return;
    if (!h || h.from !== 'mobile' || !h.session_id) { hideBar(); return; }
    const ts = Number(h.updated_at) || 0;
    if (!ts || Date.now() / 1000 - ts > 24 * 3600) { hideBar(); return; }
    if (ts <= dismissedAt()) { hideBar(); return; }
    const key = String(h.session_id) + '|' + ts + '|' + String(h.draft || '').length + '|' + String(h.pending_count || 0);
    if (key === lastKey) return;
    lastKey = key;
    const txt = byId('handoff-text');
    if (txt) {
      const bits = ['手机端最近在「' + (h.session_title || '会话') + '」'];
      const draftLen = String(h.draft || '').trim().length;
      if (draftLen) bits.push('有未发送草稿（' + draftLen + ' 字）');
      if (Number(h.pending_count) > 0) {
        const kind = h.pending_kind === 'approval' ? '待审批' : (h.pending_kind === 'ask' ? '待回答' : '待处理');
        bits.push(kind);
      }
      txt.textContent = bits.join(' · ');
    }
    b.classList.remove('hidden');
  }
  async function poll() {
    if (typeof api !== 'function') return;
    try {
      const r = await api('/api/mobile/handoff', { op: 'get' });
      const h = r && r.handoff ? r.handoff : null;
      current = h;
      render(h);
    } catch (e) { /* 接口未就绪 / 离线：下次轮询再试 */ }
  }
  function boot() {
    const b = byId('handoff-bar');
    if (!b) return;
    const go = byId('handoff-go');
    if (go) go.onclick = () => { if (current) continueOnDesktop(current); };
    const dis = byId('handoff-dismiss');
    if (dis) dis.onclick = () => {
      if (current) setDismissed(current.updated_at);
      hideBar();
      void clearServer();
      if (typeof toast === 'function') toast('已忽略这次手机交接');
    };
    poll();
    timer = setInterval(() => { if (!document.hidden) poll(); }, POLL_MS);
    window.addEventListener('focus', () => poll());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.gmHandoff = { poll: poll, render: render, continueOnDesktop: continueOnDesktop, applyDraft: applyDraft };
})();
