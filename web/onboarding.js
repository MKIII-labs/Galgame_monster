/* ============================================================
   首启 3 步引导（UX-07）
   ------------------------------------------------------------
   首页 checklist：① 配置模型并测试连接 → ② 发送第一条消息 →
   ③ 开启 Agent 并选择目录，体验一次带审批的可撤销修改。
   - 状态持久化到 localStorage（gm.onboarding.v1），完成状态只增不减；
   - 可跳过、可收起、可在首页或「设置 → 帮助 → 第一次打开」重看 / 重置；
   - 配置模型：打开设置对应字段并聚焦高亮；测试连接走 /api/chat/test；
   - 选目录：开启 Agent 后直接拉起目录选择器（或打开能力面板调审批）。
   ============================================================ */
'use strict';
(function () {
  const KEY = 'gm.onboarding.v1';
  const STEPS = [
    { id: 'model', title: '配置模型并测试连接', desc: '填写 API 密钥与模型名，再点一次「测试连接」确认能用。' },
    { id: 'firstMsg', title: '发送第一条消息', desc: '在首页灵感卡或输入框发一句话，认识过程折叠、停止与继续。' },
    { id: 'agent', title: '开启 Agent 并选择目录', desc: '选一个沙箱目录，体验一次带审批、可撤销的文件修改；不确定时可先不用。' },
  ];
  let st = load();
  let testing = false;
  let modelResult = null;   // { ok, text }
  let lastSig = '';

  function load() {
    const base = { tested: false, firstMsg: false, agentDone: false, skipped: false, collapsed: false, forceOpen: false };
    try {
      const o = JSON.parse(localStorage.getItem(KEY) || '{}');
      return (o && typeof o === 'object') ? Object.assign(base, o) : base;
    } catch (e) { return base; }
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(st)); } catch (e) { /* 隐私模式忽略 */ }
  }
  function appState() { return (typeof state !== 'undefined' && state) || {}; }
  function host() { return document.getElementById('nh-onboard'); }
  function esc(v) {
    return typeof escapeHtml === 'function' ? escapeHtml(String(v == null ? '' : v))
      : String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }
  function hasAnyMessages() {
    const list = (appState().sessions && appState().sessions.sessions) || [];
    return list.some((s) => {
      if (!s) return false;
      if (Number(s.msg_total || 0) > 0) return true;
      return Array.isArray(s.messages) && s.messages.some((m) => m && (m.role === 'user' || m.role === 'assistant'));
    });
  }
  function agentConfigured() {
    const s0 = appState();
    const sessions = (s0.sessions && s0.sessions.sessions) || [];
    if (sessions.some((s) => s && s.agent_enabled && String(s.sandbox || '').trim())) return true;
    const d = s0.draftAgent || {};
    return !!(d.enabled && String(d.sandbox || '').trim());
  }
  function flags() {
    const cfg = appState().config || {};
    const hasKey = !!String(cfg.chat_api_key || '').trim();
    const hasModel = !!String(cfg.chat_model || '').trim();
    const anyMsg = hasAnyMessages();
    return {
      hasKey: hasKey,
      hasModel: hasModel,
      model: !!(hasKey && hasModel && (st.tested || anyMsg)),
      firstMsg: !!(anyMsg || st.firstMsg),
      agent: !!(agentConfigured() || st.agentDone),
    };
  }

  /* ---------------- 打开设置并聚焦字段 ---------------- */
  function openChatField() {
    const cfg = appState().config || {};
    const prefer = String(cfg.chat_api_key || '').trim() ? 'chat-model' : 'chat-key';
    if (typeof openModal === 'function') openModal({ tab: 'chat' });
    else if (window.gmOpenSettings) window.gmOpenSettings({ tab: 'chat' });
    let tries = 45;
    const attempt = () => {
      const modal = document.getElementById('modal');
      const el = document.getElementById(prefer);
      if (modal && !modal.classList.contains('hidden') && el && el.isConnected && el.getClientRects().length) {
        const card = el.closest('.set-card');
        if (card && typeof setCardCollapsed === 'function') setCardCollapsed(card, false, true);
        try { el.scrollIntoView({ block: 'center' }); } catch (e) { /* 忽略 */ }
        try { el.focus(); if (typeof el.select === 'function') el.select(); } catch (e) { /* 忽略 */ }
        const mark = el.closest('.check-row, .field-label, .set-group') || el.parentElement || el;
        if (mark && mark.classList) {
          mark.classList.add('settings-flash');
          setTimeout(() => { try { mark.classList.remove('settings-flash'); } catch (e) { /* 忽略 */ } }, 1300);
        }
        return;
      }
      if (tries-- > 0) setTimeout(attempt, 60);
    };
    setTimeout(attempt, 50);
  }
  /* 帮助深链（UX-12）：按关键词定位到「设置 → 帮助」对应小节。
     term 可为 'model' / 'agent' 之类的短名，也可以是空格分隔的关键词（如「任务 步骤 暂停」）。 */
  function openHelpSection(kind) {
    if (typeof openModal === 'function') openModal({ tab: 'help' });
    else if (typeof window.gmOpenSettings === 'function') window.gmOpenSettings({ tab: 'help' });
    const terms = String(kind || '').toLowerCase().split(/\s+/).filter(Boolean);
    let tries = 45;
    const seek = () => {
      const modal = document.getElementById('modal');
      if (!modal || modal.classList.contains('hidden')) { if (tries-- > 0) setTimeout(seek, 60); return; }
      const details = Array.from(modal.querySelectorAll('details.help-sec'));
      const hayOf = (d) => ((d.dataset.search || '') + ' ' + (d.textContent || '').slice(0, 200)).toLowerCase();
      let hit = null;
      if (terms.length) {
        hit = details.find((d) => terms.every((t) => hayOf(d).includes(t)));
        if (!hit) hit = details.find((d) => terms.some((t) => hayOf(d).includes(t)));
      }
      if (!hit && kind === 'agent') hit = details.find((d) => /沙箱/.test(hayOf(d)) && /agent/.test(hayOf(d)));
      if (!hit && kind === 'model') hit = details.find((d) => /密钥|模型/.test(hayOf(d)));
      if (!hit) hit = details[0];
      if (hit) {
        hit.open = true;
        const sum = hit.querySelector('summary');
        try { (sum || hit).scrollIntoView({ block: 'start' }); } catch (e) { /* 忽略 */ }
        hit.classList.add('settings-flash');
        setTimeout(() => { try { hit.classList.remove('settings-flash'); } catch (e) { /* 忽略 */ } }, 1200);
      }
    };
    setTimeout(seek, 80);
  }
  window.gmOpenHelp = openHelpSection;

  /* ---------------- 各步骤动作 ---------------- */
  async function runModelTest() {
    if (testing) return;
    const cfg = appState().config || {};
    if (!String(cfg.chat_api_key || '').trim() || !String(cfg.chat_model || '').trim()) {
      modelResult = { ok: false, text: '请先填写并保存 API 密钥与模型名' };
      if (typeof toast === 'function') toast('先在设置里填写并保存模型配置', 'error');
      openChatField();
      lastSig = '';
      render();
      return;
    }
    testing = true;
    modelResult = null;
    lastSig = '';
    render();
    try {
      const r = await api('/api/chat/test', {});
      if (r && r.ok) {
        st.tested = true;
        save();
        modelResult = {
          ok: true,
          text: '连接成功 · ' + (r.model || '') + (r.ms != null ? ' · ' + r.ms + ' ms' : ''),
        };
        if (typeof toast === 'function') toast('模型连接成功', 'ok');
      } else {
        const err = (r && r.error) || '未知错误';
        modelResult = { ok: false, text: '连接失败：' + err };
        if (typeof toast === 'function') toast('连接失败：' + err, 'error');
      }
    } catch (e) {
      const err = (e && e.message) || String(e);
      modelResult = { ok: false, text: '连接失败：' + err };
      if (typeof toast === 'function') toast('连接失败：' + err, 'error');
    }
    testing = false;
    lastSig = '';
    render();
  }
  function gotoInput() {
    if (typeof setUiMode === 'function') {
      try { if (appState().uiMode !== 'solo') setUiMode('solo'); } catch (e) { /* 忽略 */ }
    }
    const inp = document.getElementById('input');
    if (inp && inp.getClientRects().length) {
      try { inp.focus(); } catch (e) { /* 忽略 */ }
      if (typeof toast === 'function') toast('在输入框写下第一句话吧');
    } else if (typeof toast === 'function') {
      toast('回到对话输入框写下第一句话吧');
    }
  }
  async function startAgentSetup() {
    const s0 = appState();
    const s = (typeof curSession === 'function') ? curSession() : null;
    const draft = s0.draftAgent || { enabled: false, sandbox: '' };
    const on = s ? !!s.agent_enabled : !!draft.enabled;
    const sandbox = s ? String(s.sandbox || '') : String(draft.sandbox || '');
    if (on && sandbox) {
      if (window.uiCap && window.uiCap.showAgent) window.uiCap.showAgent();
      if (typeof toast === 'function') toast('当前已开启 Agent（' + sandbox + '）· 可在面板里调整审批档位');
      lastSig = '';
      render();
      return;
    }
    if (!on) {
      const btn = document.getElementById('btn-agent');
      if (btn) btn.click();
      await new Promise((r) => setTimeout(r, 160));
    }
    if (typeof pickSandbox === 'function') await pickSandbox();
    else if (window.uiCap && window.uiCap.showAgent) window.uiCap.showAgent();
    lastSig = '';
    render();
  }

  /* ---------------- 渲染 ---------------- */
  function render() {
    const box = host();
    if (!box) return;
    const f = flags();
    let changed = false;
    if (f.firstMsg && !st.firstMsg) { st.firstMsg = true; changed = true; }
    if (f.agent && !st.agentDone) { st.agentDone = true; changed = true; }
    if (changed) save();
    const doneMap = { model: f.model, firstMsg: f.firstMsg, agent: f.agent };
    const doneCount = STEPS.filter((s) => doneMap[s.id]).length;
    const allDone = doneCount === STEPS.length;
    const sig = JSON.stringify([doneMap, st.skipped, st.collapsed, st.forceOpen, testing, modelResult]);
    // 首页空态被重建时（chat.js 复用 EMPTY_HTML 快照）会换成一个新的 #nh-onboard 节点：
    // 签名要挂在节点自身上，才能发现内容被清空并自动重绘。
    if (box.dataset.obSig === sig && box.firstElementChild) return;
    box.dataset.obSig = sig;
    lastSig = sig;
    if (st.skipped) {
      box.className = 'nh-onboard is-compact';
      box.innerHTML = '<div class="nh-ob-bar">'
        + '<span class="nh-ob-bar-text">新手引导已跳过</span>'
        + '<button type="button" class="nh-ob-link" data-ob="resume">重新查看引导</button></div>';
      return;
    }
    if (allDone && !st.forceOpen) {
      box.className = 'nh-onboard is-compact';
      box.innerHTML = '<div class="nh-ob-bar is-done">'
        + '<span class="nh-ob-bar-text"><span class="nh-ob-done-ico" aria-hidden="true">✓</span>新手引导已完成（' + doneCount + '/' + STEPS.length + '）</span>'
        + '<button type="button" class="nh-ob-link" data-ob="reopen">重看引导</button>'
        + '<button type="button" class="nh-ob-link" data-ob="reset">重置进度</button></div>';
      return;
    }
    if (st.collapsed && !st.forceOpen) {
      box.className = 'nh-onboard is-compact';
      box.innerHTML = '<div class="nh-ob-bar">'
        + '<span class="nh-ob-bar-text">开始使用 · 已完成 ' + doneCount + '/' + STEPS.length + '</span>'
        + '<button type="button" class="nh-ob-link" data-ob="expand">展开</button>'
        + '<button type="button" class="nh-ob-link" data-ob="skip">跳过</button></div>';
      return;
    }
    box.className = 'nh-onboard' + (allDone ? ' is-complete' : '');
    const stepsHtml = STEPS.map((s, i) => {
      const done = doneMap[s.id];
      let actions = '';
      if (s.id === 'model') {
        actions = '<button type="button" class="nh-ob-btn" data-ob-act="model-config">'
          + (f.hasKey && f.hasModel ? '修改配置' : '配置模型') + '</button>'
          + '<button type="button" class="nh-ob-btn ghost" data-ob-act="model-test"' + (testing ? ' disabled' : '') + '>'
          + (testing ? '测试中…' : '测试连接') + '</button>'
          + '<button type="button" class="nh-ob-btn ghost" data-ob-act="model-help">配置说明</button>'
          + '<span id="nh-ob-model-result" class="nh-ob-result' + (modelResult ? (modelResult.ok ? ' is-ok' : ' is-err') : '') + '" role="status">'
          + (modelResult ? esc(modelResult.text) : '') + '</span>';
      } else if (s.id === 'firstMsg') {
        actions = '<button type="button" class="nh-ob-btn" data-ob-act="first-msg">去输入框</button>';
      } else {
        actions = '<button type="button" class="nh-ob-btn" data-ob-act="agent-go">'
          + (done ? '查看 / 更换目录' : '选择目录并开启') + '</button>'
          + '<button type="button" class="nh-ob-btn ghost" data-ob-act="agent-help">安全说明</button>';
      }
      return '<li class="nh-ob-step' + (done ? ' is-done' : '') + '">'
        + '<span class="nh-ob-check" aria-hidden="true">' + (done ? '✓' : String(i + 1)) + '</span>'
        + '<div class="nh-ob-body">'
        + '<div class="nh-ob-step-title">' + esc(s.title) + '</div>'
        + '<div class="nh-ob-desc">' + esc(s.desc) + '</div>'
        + '<div class="nh-ob-actions">' + actions + '</div>'
        + '</div></li>';
    }).join('');
    box.innerHTML = '<div class="nh-ob-card">'
      + '<div class="nh-ob-head">'
      + '<div class="nh-ob-title">开始使用 <span class="nh-ob-progress">' + doneCount + '/' + STEPS.length + '</span></div>'
      + '<div class="nh-ob-head-acts">'
      + '<button type="button" class="nh-ob-link" data-ob="collapse">收起</button>'
      + '<button type="button" class="nh-ob-link" data-ob="skip">跳过</button>'
      + '</div></div>'
      + '<ol class="nh-ob-steps">' + stepsHtml + '</ol>'
      + '<div class="nh-ob-foot">'
      + (allDone
        ? '<button type="button" class="nh-ob-link" data-ob="reset">重置引导进度</button>'
        : '<span class="nh-ob-foot-hint">引导只保存在本机，可随时跳过或重看</span>')
      + '</div></div>';
  }

  function bind() {
    const box = host();
    if (!box || box._obBound) return;
    box._obBound = true;
    box.addEventListener('click', async (e) => {
      const t = e.target && e.target.closest ? e.target.closest('[data-ob], [data-ob-act]') : null;
      if (!t) return;
      const act = t.dataset.obAct;
      if (act) {
        if (act === 'model-config') openChatField();
        else if (act === 'model-test') await runModelTest();
        else if (act === 'model-help') openHelpSection('model');
        else if (act === 'first-msg') gotoInput();
        else if (act === 'agent-go') await startAgentSetup();
        else if (act === 'agent-help') openHelpSection('agent');
        return;
      }
      const cmd = t.dataset.ob;
      if (cmd === 'skip') { st.skipped = true; st.forceOpen = false; save(); lastSig = ''; render(); }
      else if (cmd === 'resume' || cmd === 'reopen') { st.skipped = false; st.collapsed = false; st.forceOpen = true; save(); lastSig = ''; render(); }
      else if (cmd === 'reset') {
        st.tested = false; st.firstMsg = false; st.agentDone = false;
        st.collapsed = false; st.forceOpen = true; st.skipped = false;
        modelResult = null;
        save(); lastSig = ''; render();
      } else if (cmd === 'collapse') { st.collapsed = true; st.forceOpen = false; save(); lastSig = ''; render(); }
      else if (cmd === 'expand') { st.collapsed = false; st.forceOpen = false; save(); lastSig = ''; render(); }
    });
  }
  function bindHelpLink() {
    const b = document.getElementById('help-replay-onboard');
    if (!b || b._obBound) return;
    b._obBound = true;
    b.addEventListener('click', () => {
      if (typeof closeModal === 'function') { try { closeModal(true); } catch (e) { /* 忽略 */ } }
      else { const c = document.getElementById('btn-close-modal'); if (c) c.click(); }
      if (typeof setUiMode === 'function') { try { setUiMode('solo'); } catch (e) { /* 忽略 */ } }
      const open = () => {
        st.skipped = false; st.collapsed = false; st.forceOpen = true;
        save(); lastSig = ''; render();
        const box = host();
        if (box && box.scrollIntoView) { try { box.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ } }
      };
      setTimeout(() => {
        const box = host();
        if (!box || !box.getClientRects().length) {
          if (typeof newSession === 'function') {
            try {
              const p = newSession();
              if (p && typeof p.then === 'function') p.then(() => setTimeout(open, 160)).catch(() => {});
            } catch (e) { /* 忽略 */ }
          }
        }
        setTimeout(open, 180);
      }, 140);
    });
  }
  function sync() {
    bind();
    bindHelpLink();
    render();
  }
  window.gmOnboarding = {
    sync: sync,
    reopen: () => { st.skipped = false; st.collapsed = false; st.forceOpen = true; save(); lastSig = ''; sync(); },
    reset: () => {
      st.tested = false; st.firstMsg = false; st.agentDone = false;
      st.collapsed = false; st.forceOpen = true; st.skipped = false;
      modelResult = null; save(); lastSig = ''; sync();
    },
  };
  if (window.gmCommands && typeof window.gmCommands.register === 'function') {
    window.gmCommands.register({
      id: 'cmd:onboard', label: '重看新手引导', sub: '首页 3 步开始使用清单', group: '工具',
      keywords: 'onboarding guide 引导 新手 开始 起步', run: () => window.gmOnboarding.reopen(),
    });
  }
  sync();
  setTimeout(sync, 500);
  setTimeout(sync, 1600);
  window.addEventListener('focus', () => sync());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
})();
