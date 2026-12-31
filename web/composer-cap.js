/* ============================================================
   输入区「能力」浮层
   ------------------------------------------------------------
   视觉层级：核心「本轮能力」主卡、次要「执行策略」默认折叠、
   辅助「输入优化」底部动作条；Agent 设置收进单层详情视图。
   ============================================================ */
'use strict';
(function () {
  const $ = (sel) => document.querySelector(sel);
  const btn = $('#btn-cap');
  const tray = $('#cap-tray');
  const dot = $('#cap-dot');
  if (!btn || !tray) return;
  const viewMain = $('#cap-view-main');
  const viewAgent = $('#cap-agent-view');
  const agentMore = $('#btn-agent-more');
  const backBtn = $('#cap-back');
  const summary = $('#cap-summary');
  const hint = $('#cap-hint');
  const detailHint = $('#cap-detail-hint');
  const policy = $('#cap-policy');
  const policyToggle = $('#cap-policy-toggle');
  const DEFAULT_HINT = hint ? hint.textContent : '';
  const DEFAULT_DETAIL_HINT = detailHint ? detailHint.textContent : '';
  const LEVEL_LABEL = { low: '低', medium: '中', high: '高', max: '最高' };
  let currentView = 'main';
  let summaryTimer = 0;

  function baseName(p) {
    return String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
  }
  function capAgent() {
    const s = (typeof curSession === 'function') ? curSession() : null;
    const draft = (typeof state !== 'undefined' && state.draftAgent) || {};
    return {
      on: s ? !!s.agent_enabled : !!draft.enabled,
      sandbox: s ? String(s.sandbox || '') : String(draft.sandbox || ''),
    };
  }
  /** 本轮真正会生效的能力摘要（不含全局执行策略）。 */
  function activeItems() {
    const st = (typeof state !== 'undefined' && state) || {};
    const out = [];
    if (st.thinkEnabled) out.push('深度思考·' + (LEVEL_LABEL[st.thinkLevel] || '高'));
    const searchOk = (typeof hasSearchKey === 'function') ? hasSearchKey() : true;
    if (st.searchEnabled && searchOk) out.push('联网搜索');
    const a = capAgent();
    if (a.on) out.push('Agent' + (a.sandbox ? '·' + baseName(a.sandbox) : '·未选目录'));
    return out;
  }
  function setPressed(sel, on) {
    const el = $(sel);
    if (el) el.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  function sync() {
    const items = activeItems();
    if (dot) dot.classList.toggle('hidden', !items.length);
    if (summary && !summary.classList.contains('is-feedback')) {
      summary.textContent = items.length ? (items.length + ' 项已开启') : '按需开启';
      summary.title = items.length ? ('本轮：' + items.join(' · ')) : '按需开启';
    }
    const full = items.length
      ? '能力：本轮已开启 ' + items.join(' / ')
      : '能力：深度思考 / 联网搜索 / Agent / 输入优化';
    btn.title = full;
    btn.setAttribute('aria-label', full);
    const st = (typeof state !== 'undefined' && state) || {};
    setPressed('#btn-think', !!st.thinkEnabled);
    setPressed('#btn-search', !!st.searchEnabled && (typeof hasSearchKey === 'function' ? hasSearchKey() : true));
    setPressed('#btn-agent', capAgent().on);
    if (window.gmComposerUx && typeof window.gmComposerUx.sync === 'function') window.gmComposerUx.sync();
  }
  function setHint(text) {
    const el = currentView === 'agent' ? detailHint : hint;
    if (!el) return;
    el.textContent = text || (currentView === 'agent' ? DEFAULT_DETAIL_HINT : DEFAULT_HINT);
  }
  /** 开关 / 选项结果在浮层标题右侧就地反馈 2 秒，不弹底部 toast。 */
  function flash(msg, kind) {
    if (!summary) return;
    clearTimeout(summaryTimer);
    summary.textContent = String(msg || '');
    summary.title = summary.textContent;
    summary.classList.toggle('is-error', kind === 'error');
    summary.classList.add('is-feedback');
    summaryTimer = setTimeout(() => {
      summary.classList.remove('is-feedback', 'is-error');
      sync();
    }, 2000);
  }
  function focusFirst(scope) {
    if (!scope) return;
    const f = scope.querySelector('button:not([disabled]):not(.hidden):not(.cap-back):not(.cap-icon-btn)')
      || scope.querySelector('button:not([disabled]):not(.hidden)');
    if (f) setTimeout(() => { try { f.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } }, 0);
  }
  function setPolicyOpen(open) {
    if (!policy || !policyToggle) return;
    policy.classList.toggle('is-open', !!open);
    policyToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  function setView(v, opts) {
    const next = v === 'agent' ? 'agent' : 'main';
    const prev = currentView;
    currentView = next;
    if (viewMain) viewMain.classList.toggle('hidden', next !== 'main');
    if (viewAgent) viewAgent.classList.toggle('hidden', next !== 'agent');
    if (agentMore) agentMore.setAttribute('aria-expanded', next === 'agent' ? 'true' : 'false');
    setHint('');
    tray.scrollTop = 0;
    if (next === 'agent') {
      if (typeof window.refreshAgentRulesHint === 'function') window.refreshAgentRulesHint();
      if (!(opts && opts.silent)) focusFirst(viewAgent);
    } else if (prev === 'agent' && agentMore && !(opts && opts.silent)) {
      setTimeout(() => { try { agentMore.focus(); } catch (e) { /* 忽略 */ } }, 0);
    }
  }
  let ov = null;   // UX-09：统一浮层句柄（Esc 栈顶 / 焦点归还）
  function hideTray() {
    tray.classList.add('hidden');
    btn.classList.remove('is-open');
    btn.setAttribute('aria-expanded', 'false');
    setView('main', { silent: true });
    setHint('');
    if (tray.contains(document.activeElement)) btn.focus();
  }
  function setOpen(open) {
    if (open) {
      const wasClosed = tray.classList.contains('hidden');
      tray.classList.remove('hidden');
      btn.classList.add('is-open');
      btn.setAttribute('aria-expanded', 'true');
      setView('main', { silent: true });
      // 每次重新打开回到「执行策略默认收起」的轻盈形态
      if (wasClosed) setPolicyOpen(false);
      focusFirst(viewMain);
      if (summary && summary.classList.contains('is-feedback')) {
        // 重新打开时清掉残留的反馈态，显示当前摘要
        clearTimeout(summaryTimer);
        summary.classList.remove('is-feedback', 'is-error');
        sync();
      }
      if (window.gmOverlay && !ov) {
        ov = window.gmOverlay.open({
          id: 'cap-tray', root: tray, panel: tray,
          initial: () => (currentView === 'agent' ? viewAgent : viewMain),
          trap: true, inert: false, esc: true,
          // 详情页按 Esc 先返回主视图，主视图再关闭
          onEsc: () => { if (currentView === 'agent') { setView('main'); return true; } return false; },
          onClose: () => { ov = null; hideTray(); },
        });
      }
    } else {
      if (ov && !ov.isClosed()) { ov.close('api'); return; }
      ov = null;
      hideTray();
    }
  }
  function openSearchConfig() {
    setOpen(false);
    if (window.gmOpenSettings) window.gmOpenSettings({ tab: 'search' });
    else toast('打开设置失败，请手动进入 设置 → 联网与检索', 'error');
  }
  // 悬停 / 聚焦提示统一显示在浮层底部，不用浏览器原生 title 黑框
  Array.from(tray.querySelectorAll('[data-tip]')).forEach((el) => {
    const show = () => setHint(el.dataset.tip || '');
    const hide = () => setHint('');
    el.addEventListener('mouseenter', show);
    el.addEventListener('focus', show);
    el.addEventListener('mouseleave', hide);
    el.addEventListener('blur', hide);
  });
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(tray.classList.contains('hidden'));
  });
  tray.querySelectorAll('.cap-close-btn').forEach((b) => {
    b.addEventListener('click', (e) => { e.stopPropagation(); setOpen(false); });
  });
  if (policyToggle) {
    policyToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      setPolicyOpen(!(policy && policy.classList.contains('is-open')));
    });
  }
  if (agentMore) {
    agentMore.addEventListener('click', (e) => {
      e.stopPropagation();
      if (tray.classList.contains('hidden')) setOpen(true);
      setView('agent');
    });
  }
  if (backBtn) backBtn.addEventListener('click', () => setView('main'));
  const searchCfg = $('#btn-search-config');
  if (searchCfg) searchCfg.addEventListener('click', (e) => { e.stopPropagation(); openSearchConfig(); });
  document.addEventListener('click', (e) => {
    if (tray.classList.contains('hidden')) return;
    const t = e.target;
    if (t && t.closest && (t.closest('#cap-tray') || t.closest('#btn-cap'))) return;
    setOpen(false);
  });
  // 捕获阶段处理 Esc：详情页先返回主视图，主视图再关闭；避免被其他浮层的 Esc 监听同时收走
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || tray.classList.contains('hidden')) return;
    e.preventDefault();
    e.stopPropagation();
    if (currentView === 'agent') setView('main');
    else setOpen(false);
  }, true);
  // 兜底：其它同步逻辑只切了 active / on 类时也刷新摘要与能力按钮
  const left = $('.toolbar-left');
  if (left && typeof MutationObserver === 'function') {
    new MutationObserver(sync).observe(left, {
      subtree: true, attributes: true, attributeFilter: ['class'],
    });
  }
  sync();
  window.uiCap = {
    open: () => setOpen(true),
    close: () => setOpen(false),
    showAgent: () => { if (tray.classList.contains('hidden')) setOpen(true); setView('agent'); },
    openSearchConfig,
    sync,
    flash,
  };
})();
