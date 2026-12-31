/* ============================================================
   输入区渐进披露（UX-06）
   ------------------------------------------------------------
   - 输入框上方默认只显示状态摘要 chips（模型 / Agent / 联网 / 深度），
     点击 chip 直接切换或打开对应设置，不再靠小圆点猜状态；
   - 场景预设：只聊聊 / 读资料 / 改代码 / 自动化，一键改变本轮能力组合，
     与预设不一致时显示「已自定义」；
   - 内联提示：Agent 开但未选目录 → 「选择目录」；完全访问审批 / 联网开启 → 浅色提示；
   - 空输入轻提示：/ 查看指令 · # 引用文件/知识 · 拖入附件（点击可直接展开分组面板）；
   - 高级项仍在「能力」面板（composer-cap.js）内，能力面板保留全部原有入口。
   ============================================================ */
'use strict';
(function () {
  const $ = (sel) => document.querySelector(sel);
  const caps = $('#composer-caps');
  const tipBox = $('#composer-inline-tip');
  if (!caps) return;
  const LEVEL_LABEL = { low: '低', medium: '中', high: '高', max: '最高' };
  const PRESETS = [
    { id: 'chat', label: '只聊聊', title: '只聊聊：关闭 Agent / 联网 / 深度思考', match: (s) => !s.thinkOn && !s.searchOn && !s.agentOn },
    { id: 'read', label: '读资料', title: '读资料：开启联网搜索，关闭 Agent', match: (s) => !s.thinkOn && s.searchOn && !s.agentOn },
    { id: 'code', label: '改代码', title: '改代码：开启 Agent 并保持手动审批', match: (s) => s.agentOn && s.approval === 'ask' },
    { id: 'auto', label: '自动化', title: '自动化：开启 Agent、自动审批与自动续跑', match: (s) => s.agentOn && s.approval === 'ai' && s.continueOn },
  ];
  let raf = 0;

  function getState() { return (typeof state !== 'undefined' && state) ? state : {}; }
  function currentState() {
    const st = getState();
    const s = (typeof curSession === 'function') ? curSession() : null;
    const draft = st.draftAgent || {};
    const agentOn = s ? !!s.agent_enabled : !!draft.enabled;
    const sandbox = s ? String(s.sandbox || '') : String(draft.sandbox || '');
    const approval = (typeof normApproval === 'function') ? normApproval(s && s.approval_mode)
      : String((s && s.approval_mode) || 'ai');
    const cfg = st.config || {};
    const searchOk = (typeof hasSearchKey === 'function') ? hasSearchKey() : true;
    const searchOn = !!st.searchEnabled && searchOk;
    const thinkOn = !!st.thinkEnabled;
    const acRaw = parseInt(cfg.agent_auto_continue, 10);
    const continueOn = !(Number.isFinite(acRaw) && acRaw === 0);
    const model = String(cfg.chat_model || '').trim();
    return {
      agentOn: agentOn, sandbox: sandbox, approval: approval,
      searchOn: searchOn, searchOk: searchOk,
      thinkOn: thinkOn, thinkLevel: st.thinkLevel || cfg.chat_think_level || 'high',
      continueOn: continueOn, model: model, cfg: cfg,
    };
  }
  function shortModel(m) {
    const s = String(m || '');
    return s.length > 18 ? (s.slice(0, 16) + '…') : s;
  }
  function esc(v) {
    return typeof escapeHtml === 'function' ? escapeHtml(String(v == null ? '' : v))
      : String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }
  function openSettings(tab) {
    if (typeof openModal === 'function') openModal({ tab: tab || 'chat' });
    else if (window.gmOpenSettings) window.gmOpenSettings({ tab: tab || 'chat' });
    else if (typeof toast === 'function') toast('请从侧栏打开设置', 'error');
  }

  /* ---------------- DOM 骨架 ---------------- */
  caps.innerHTML =
    '<button type="button" class="cap-chip" id="chip-model" title="模型接入：点击打开设置">'
      + '<span class="cap-chip-k">模型</span><span class="cap-chip-v" id="chip-model-v">—</span></button>'
    + '<button type="button" class="cap-chip" id="chip-agent" aria-pressed="false" title="Agent 沙箱：点击切换">'
      + '<span class="cap-chip-k">Agent</span><span class="cap-chip-v" id="chip-agent-v">关</span></button>'
    + '<button type="button" class="cap-chip" id="chip-search" aria-pressed="false" title="联网搜索：点击切换">'
      + '<span class="cap-chip-k">联网</span><span class="cap-chip-v" id="chip-search-v">关</span></button>'
    + '<button type="button" class="cap-chip" id="chip-think" aria-pressed="false" title="深度思考：点击切换">'
      + '<span class="cap-chip-k">深度</span><span class="cap-chip-v" id="chip-think-v">关</span></button>'
    + '<span id="composer-caps-state" class="composer-caps-state" aria-live="polite"></span>'
    + '<span class="composer-presets" role="group" aria-label="场景预设">'
    + PRESETS.map((p) => '<button type="button" class="cap-preset" data-preset="' + p.id
      + '" title="' + esc(p.title) + '">' + esc(p.label) + '</button>').join('')
    + '</span>';

  /* ---------------- 内联风险 / 待办提示 ---------------- */
  function syncTip(s) {
    if (!tipBox) return;
    let msg = '';
    let action = '';
    let actLabel = '';
    let warn = false;
    if (s.agentOn && !s.sandbox) {
      msg = 'Agent 已开启但还没选沙箱目录：选择后才能读写文件。';
      action = 'pick-dir'; actLabel = '选择目录'; warn = true;
    } else if (s.agentOn && s.approval === 'full') {
      msg = '审批档位为「完全访问」：命令会直接执行、不再逐条确认（仍限在沙箱内）。';
      action = 'open-approval'; actLabel = '调整审批'; warn = true;
    } else if (s.searchOn) {
      msg = '联网搜索已开启：本轮会检索网页并把结果发给模型（增加耗时与费用）。';
      action = 'open-search'; actLabel = '查看设置'; warn = false;
    }
    if (!msg) {
      tipBox.classList.add('hidden');
      tipBox.dataset.key = '';
      tipBox.innerHTML = '';
      return;
    }
    const key = action + '|' + msg;
    if (tipBox.dataset.key === key && !tipBox.classList.contains('hidden')) return;
    tipBox.dataset.key = key;
    tipBox.classList.remove('hidden');
    tipBox.classList.toggle('is-warn', warn);
    tipBox.innerHTML = '<span class="cit-msg">' + esc(msg) + '</span>'
      + '<button type="button" data-cit-act="' + action + '">' + esc(actLabel) + '</button>';
  }
  if (tipBox) {
    tipBox.addEventListener('click', (e) => {
      const b = e.target && e.target.closest ? e.target.closest('[data-cit-act]') : null;
      if (!b) return;
      const act = b.dataset.citAct;
      if (act === 'pick-dir') {
        if (typeof pickSandbox === 'function') pickSandbox();
        else if (window.uiCap && window.uiCap.showAgent) window.uiCap.showAgent();
      } else if (act === 'open-approval') {
        if (window.uiCap && window.uiCap.showAgent) window.uiCap.showAgent();
        else if (typeof pickSandbox === 'function') pickSandbox();
      } else if (act === 'open-search') {
        openSettings('search');
      }
    });
  }

  /* ---------------- 同步芯片 / 预设 / 提示 ---------------- */
  // 仅在值变化时写 DOM 属性：避免 MutationObserver 被自己的写入反复触发（同步属性会进死循环）
  function setA(el, name, val) {
    if (!el) return;
    const next = String(val == null ? '' : val);
    if (el.getAttribute(name) !== next) el.setAttribute(name, next);
  }
  function setT(el, val) {
    if (!el) return;
    const next = String(val == null ? '' : val);
    if (el.textContent !== next) el.textContent = next;
  }
  function sync() {
    raf = 0;
    const s = currentState();
    const byId = (id) => document.getElementById(id);
    const modelChip = byId('chip-model');
    const modelVal = byId('chip-model-v');
    setT(modelVal, s.model ? shortModel(s.model) : '未配置');
    if (modelChip) {
      modelChip.classList.toggle('is-warn', !s.model);
      setA(modelChip, 'title', s.model ? ('当前模型：' + s.model + '（点击打开模型接入设置）') : '尚未配置模型（点击打开设置）');
    }
    const agentChip = byId('chip-agent');
    const agentVal = byId('chip-agent-v');
    setA(agentChip, 'aria-pressed', s.agentOn ? 'true' : 'false');
    if (agentVal) {
      const base = s.sandbox ? String(s.sandbox).split(/[\\/]/).filter(Boolean).pop() : '';
      setT(agentVal, !s.agentOn ? '关' : (base ? ('开 · ' + shortModel(base).slice(0, 14)) : '开 · 未选目录'));
    }
    if (agentChip) {
      agentChip.classList.toggle('is-warn', s.agentOn && !s.sandbox);
      setA(agentChip, 'title', s.agentOn ? ('Agent 已开启' + (s.sandbox ? '（' + s.sandbox + '）' : '，尚未选择沙箱目录') + ' · 点击关闭')
        : 'Agent 已关闭 · 点击开启（在沙箱目录内读写文件并执行命令）');
    }
    const searchChip = byId('chip-search');
    const searchVal = byId('chip-search-v');
    setA(searchChip, 'aria-pressed', s.searchOn ? 'true' : 'false');
    setT(searchVal, s.searchOn ? '开' : (s.searchOk ? '关' : '未配置'));
    setA(searchChip, 'title', s.searchOn ? '联网搜索已开启 · 点击关闭'
      : (s.searchOk ? '联网搜索已关闭 · 点击开启' : '尚未配置搜索服务 · 点击打开设置'));
    const thinkChip = byId('chip-think');
    const thinkVal = byId('chip-think-v');
    setA(thinkChip, 'aria-pressed', s.thinkOn ? 'true' : 'false');
    setT(thinkVal, s.thinkOn ? (LEVEL_LABEL[s.thinkLevel] || '高') : '关');
    setA(thinkChip, 'title', s.thinkOn ? ('深度思考已开启（' + (LEVEL_LABEL[s.thinkLevel] || '高') + '）· 点击关闭')
      : '深度思考已关闭 · 点击开启');
    // 场景预设：命中的高亮；有任一能力开启但不匹配 → 已自定义
    const hit = PRESETS.find((p) => p.match(s));
    caps.querySelectorAll('.cap-preset').forEach((b) => {
      const on = !!hit && b.dataset.preset === hit.id;
      b.classList.toggle('active', on);
      setA(b, 'aria-pressed', on ? 'true' : 'false');
    });
    const stateEl = byId('composer-caps-state');
    if (stateEl) {
      const anyOn = s.agentOn || s.searchOn || s.thinkOn;
      if (!hit && anyOn) {
        stateEl.textContent = '已自定义';
        stateEl.classList.add('is-custom');
      } else {
        stateEl.textContent = '';
        stateEl.classList.remove('is-custom');
      }
    }
    syncTip(s);
    refreshEmptyTip();
  }
  function scheduleSync() {
    if (raf) return;
    raf = requestAnimationFrame(sync);
  }

  /* ---------------- 场景预设 ---------------- */
  async function applyPreset(id) {
    const preset = PRESETS.find((x) => x.id === id);
    if (!preset) return;
    const s = currentState();
    const flash = (m) => {
      if (window.uiCap && typeof window.uiCap.flash === 'function') window.uiCap.flash(m);
      else if (typeof toast === 'function') toast(m, 'ok');
    };
    if (id === 'chat') {
      if (s.thinkOn) $('#btn-think').click();
      if (s.searchOn) $('#btn-search').click();
      if (s.agentOn) $('#btn-agent').click();
      flash('预设：只聊聊');
    } else if (id === 'read') {
      if (s.thinkOn) $('#btn-think').click();
      if (!s.searchOn) {
        if (!s.searchOk) { openSettings('search'); return; }
        $('#btn-search').click();
      }
      if (s.agentOn) $('#btn-agent').click();
      flash('预设：读资料（联网搜索开，Agent 关）');
    } else if (id === 'code') {
      if (!s.agentOn) $('#btn-agent').click();
      if (s.approval !== 'ask' && typeof setApprovalMode === 'function') await setApprovalMode('ask');
      flash('预设：改代码（Agent 开 · 手动审批）');
    } else if (id === 'auto') {
      if (!s.agentOn) $('#btn-agent').click();
      if (s.approval !== 'ai' && typeof setApprovalMode === 'function') await setApprovalMode('ai');
      if (!s.continueOn && typeof setAutoContinue === 'function') await setAutoContinue(-1);
      if (s.cfg.agent_plan_enabled === false && typeof setAgentFlowToggle === 'function') await setAgentFlowToggle('agent_plan_enabled', true);
      if (s.cfg.agent_acceptance_enabled === false && typeof setAgentFlowToggle === 'function') await setAgentFlowToggle('agent_acceptance_enabled', true);
      flash('预设：自动化（Agent 开 · 自动审批 · 自动续跑）');
    }
    scheduleSync();
    setTimeout(scheduleSync, 350);
  }

  /* ---------------- 芯片 / 预设点击 ---------------- */
  caps.addEventListener('click', (e) => {
    const chip = e.target && e.target.closest ? e.target.closest('.cap-chip') : null;
    if (chip) {
      const id = chip.id;
      if (id === 'chip-model') openSettings('chat');
      else if (id === 'chip-agent') { const b = $('#btn-agent'); if (b) b.click(); }
      else if (id === 'chip-search') { const b = $('#btn-search'); if (b) b.click(); }
      else if (id === 'chip-think') { const b = $('#btn-think'); if (b) b.click(); }
      scheduleSync();
      setTimeout(scheduleSync, 300);
      return;
    }
    const pbtn = e.target && e.target.closest ? e.target.closest('.cap-preset') : null;
    if (pbtn) applyPreset(pbtn.dataset.preset);
  });

  /* ---------------- 空输入轻提示 ---------------- */
  function refreshEmptyTip() {
    const tip = document.getElementById('composer-empty-tip');
    const inp = document.getElementById('input');
    if (!tip || !inp) return;
    const composing = inp.dataset.composing === '1';
    tip.classList.toggle('hidden', composing || !!inp.value);
  }
  function bindEmptyTip() {
    const tip = document.getElementById('composer-empty-tip');
    const inp = document.getElementById('input');
    if (!tip || !inp) return;
    inp.addEventListener('input', refreshEmptyTip);
    inp.addEventListener('compositionstart', () => { inp.dataset.composing = '1'; refreshEmptyTip(); });
    inp.addEventListener('compositionend', () => { delete inp.dataset.composing; setTimeout(refreshEmptyTip, 0); });
    tip.querySelectorAll('[data-cet]').forEach((b) => {
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', (e) => {
        e.preventDefault();
        const ch = b.dataset.cet;
        try { inp.focus(); } catch (err) { /* 忽略 */ }
        if (inp.value) return;
        inp.value = ch;
        try { inp.setSelectionRange(1, 1); } catch (err) { /* 忽略 */ }
        // 走原生 input 事件：composer.js 会据此展开 `/` 指令或 `#` 引用分组面板
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        refreshEmptyTip();
      });
    });
    refreshEmptyTip();
  }

  /* ---------------- 上下文条：接近上限时可点击打开压缩 / 来源 ---------------- */
  function bindCtxMeter() {
    const el = document.getElementById('ctx-meter');
    if (!el || el.dataset.ctxBound === '1') return;
    el.dataset.ctxBound = '1';
    el.classList.add('is-clickable');
    el.setAttribute('role', 'button');
    el.setAttribute('tabindex', '0');
    const open = () => { if (typeof openCtxDetail === 'function') openCtxDetail(); };
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  }

  /* ---------------- 观察状态变化，自动刷新 ---------------- */
  function watch() {
    const root = $('.composer');
    if (root && typeof MutationObserver === 'function') {
      new MutationObserver(scheduleSync).observe(root, {
        subtree: true, attributes: true, attributeFilter: ['class', 'aria-pressed', 'checked', 'hidden'],
      });
    }
    window.addEventListener('focus', scheduleSync);
  }

  bindEmptyTip();
  bindCtxMeter();
  watch();
  sync();
  // 初始化时序兜底：配置 / 会话就绪后再校准一次
  setTimeout(sync, 300);
  setTimeout(sync, 1200);
  window.gmComposerUx = { sync: sync, applyPreset: applyPreset, presets: PRESETS.map((p) => p.id) };
})();
