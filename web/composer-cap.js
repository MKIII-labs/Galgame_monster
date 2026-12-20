/* ============================================================
   输入区「能力」浮层
   ------------------------------------------------------------
   分三块：本轮能力（深度思考 / 联网搜索 / Agent 沙箱）、执行策略
   （自动续跑 / Agent 计划 / Agent 验收，全局保存）、输入优化
   （轻改 / 深度具体化）。
   Agent 设置收进浮层内的详情视图（单层钻取），不再做嵌套小菜单。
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
  const DEFAULT_HINT = hint ? hint.textContent : '';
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
      summary.textContent = items.length ? '本轮：' + items.join(' · ') : '按需开启';
      summary.title = summary.textContent;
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
  }
  function setHint(text) {
    if (hint) hint.textContent = text || DEFAULT_HINT;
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
    const f = scope.querySelector('button:not([disabled]):not(.hidden):not(.cap-back)')
      || scope.querySelector('button:not([disabled]):not(.hidden)');
    if (f) setTimeout(() => { try { f.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } }, 0);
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
    } else if (prev === 'agent') {
      if (agentMore && !(opts && opts.silent)) setTimeout(() => { try { agentMore.focus(); } catch (e) { /* 忽略 */ } }, 0);
    }
  }
  function setOpen(open) {
    if (open) {
      tray.classList.remove('hidden');
      btn.classList.add('is-open');
      btn.setAttribute('aria-expanded', 'true');
      setView('main', { silent: true });
      focusFirst(viewMain);
      if (summary && summary.classList.contains('is-feedback')) {
        // 重新打开时清掉残留的反馈态，显示当前摘要
        clearTimeout(summaryTimer);
        summary.classList.remove('is-feedback', 'is-error');
        sync();
      }
    } else {
      tray.classList.add('hidden');
      btn.classList.remove('is-open');
      btn.setAttribute('aria-expanded', 'false');
      setView('main', { silent: true });
      setHint('');
      if (tray.contains(document.activeElement)) btn.focus();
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
