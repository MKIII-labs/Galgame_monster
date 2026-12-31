/* ============================================================
   界面重构壳层（P1）：顶栏同步 / 右侧检查器
   ------------------------------------------------------------
   只做展示与入口整合：
   - 上下文 / 工具 / 用量 / 轨迹四个查看器收进右侧检查器；
   - 原有 openCtxDetail / openUsage / openTrajectory 仍可复用；
   - 不改任何业务数据与接口。
   ============================================================ */
'use strict';
(function () {
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const MODE_META = {
    solo: ['对话', 'Solo'], ide: ['工作区', 'IDE'], hall: ['功能大厅', '大厅'], work: ['工作台', '看板'], plugins: ['插件', '市场'],
  };
  function currentMode() {
    const main = $('#main');
    if (!main) return 'solo';
    for (const key of ['ide', 'hall', 'work', 'plugins']) {
      if (main.classList.contains(key + '-mode')) return key;
    }
    return 'solo';
  }
  function hallLabel() {
    const t = $('#hall-title');
    const txt = t ? (t.textContent || '').trim() : '';
    return (!txt || txt === '功能大厅') ? '互动玩法' : txt;
  }
  function workLabel() {
    const s = $('#work-sub');
    const txt = s ? (s.textContent || '').trim() : '';
    return txt || '看板';
  }
  function syncTopbar() {
    const mode = currentMode();
    const meta = MODE_META[mode] || MODE_META.solo;
    const title = $('#app-page-title');
    const sub = $('#app-page-sub');
    let subText = meta[1];
    if (mode === 'hall') subText = hallLabel();
    if (mode === 'work') subText = workLabel();
    if (title && title.textContent !== meta[0]) title.textContent = meta[0];
    if (sub && sub.textContent !== subText) sub.textContent = subText;
    const pb = $('#btn-plugins');
    if (pb) pb.classList.toggle('active', mode === 'plugins');
  }
  const main = $('#main');
  if (main) {
    // 模式切换同时决定检查器是否可用（大厅 / 工作台 / 插件里不显示）
    new MutationObserver(() => {
      syncTopbar(); syncInspectorMode();
      // 阅读器挂在 IDE 编辑区时，离开 IDE 就收起，避免带着临时布局留在隐藏面板里。
      const mode = currentMode();
      const openRd = Array.from(document.querySelectorAll('.rd-root')).some((r) =>
        !r.classList.contains('hidden') && (r.classList.contains('rd-in-editor') || r.classList.contains('rd-fullscreen')));
      if (mode !== 'ide' && openRd && window.Reader) {
        if (typeof window.Reader.closeAll === 'function') window.Reader.closeAll();
        else if (typeof window.Reader.close === 'function') window.Reader.close();
      }
    }).observe(main, { attributes: true, attributeFilter: ['class'] });
  }
  // 大厅模块标题 / 工作台副标题由各自脚本改写，顶栏跟着同步，避免两处标题各说各话
  ['#hall-title', '#work-sub'].forEach((sel) => {
    const node = $(sel);
    if (!node) return;
    new MutationObserver(syncTopbar).observe(node, {
      subtree: true, childList: true, characterData: true,
    });
  });
  syncTopbar();
  /* ---------------- 检查器 ---------------- */
  const insp = $('#inspector');
  const inspBtn = $('#btn-inspector');
  const inspBackdrop = $('#insp-backdrop');
  const INSP_OPEN_KEY = 'gm.inspectorOpen';
  const INSP_WIDTH_KEY = 'gm.inspectorW';
  const INSP_W = { min: 300, max: 560, def: 360 };
  const INSP_TAB_META = {
    overview: { title: '概览', sub: '上下文与近 7 天用量', icon: '#i-panel' },
    today: { title: '今日', sub: '日程、进行中与待办', icon: '#i-workbench' },
    plan: { title: '计划', sub: '当前任务执行计划', icon: '#i-bulb' },
    changes: { title: '变更', sub: '本轮待审阅文件', icon: '#i-code' },
    tools: { title: '工具', sub: '最近一次回复的调用', icon: '#i-toolbox' },
    aside: { title: '旁注', sub: '本会话划词提问', icon: '#i-note' },
  };
  let activeTab = 'overview';
  let usageAt = 0;
  let usageLoading = false;
  let ctxPartsAt = 0;
  let ctxPartsSid = '';
  let changesSig = '';
  let toolsWatch = null;
  let inspWanted = false;
  try { inspWanted = localStorage.getItem(INSP_OPEN_KEY) === '1'; } catch (e) { inspWanted = false; }
  const fmt = (n) => (typeof fmtNum === 'function' ? fmtNum(n) : String(Number(n) || 0));
  const toastSafe = (msg, kind) => {
    if (typeof toast === 'function') toast(msg, kind || 'error');
  };
  const currentSid = () => String((typeof state !== 'undefined' && state.sessions && state.sessions.current) || '');
  function inspAllowed() {
    return currentMode() === 'solo' || currentMode() === 'ide';
  }
  function clampInspWidth(w) {
    const vwMax = Math.max(INSP_W.min, Math.round(window.innerWidth * 0.5));
    const max = Math.min(INSP_W.max, vwMax);
    return Math.max(INSP_W.min, Math.min(max, Math.round(Number(w) || INSP_W.def)));
  }
  function applyInspWidth(w) {
    if (!insp) return INSP_W.def;
    const px = clampInspWidth(w);
    insp.style.setProperty('--insp-w', px + 'px');
    return px;
  }
  function saveInspWidth() {
    if (!insp) return;
    const w = parseInt(insp.style.getPropertyValue('--insp-w'), 10);
    if (!w) return;
    try { localStorage.setItem(INSP_WIDTH_KEY, String(w)); } catch (e) { /* 隐私模式 */ }
  }
  (function restoreInspWidth() {
    let w = 0;
    try { w = Number(localStorage.getItem(INSP_WIDTH_KEY)) || 0; } catch (e) { w = 0; }
    // 旧默认 320 在升级后的卡片布局里偏挤；未手动加宽的旧默认值直接迁到新默认 360
    if (w === 320) w = INSP_W.def;
    if (w) applyInspWidth(w);
  })();
  function setTabBadge(name, n) {
    const el = $('#insp-badge-' + name);
    if (!el) return;
    el.textContent = String(n || 0);
    el.classList.toggle('hidden', !n);
  }
  function selectTab(name) {
    activeTab = name;
    const meta = INSP_TAB_META[name] || INSP_TAB_META.overview;
    const headTitle = $('#insp-head-title');
    const headSub = $('#insp-head-sub');
    const headIcon = $('#insp-head-icon-use');
    if (headTitle) headTitle.textContent = meta.title;
    if (headSub) headSub.textContent = meta.sub;
    if (headIcon) headIcon.setAttribute('href', meta.icon);
    $$('.insp-tab').forEach((b) => {
      const on = b.dataset.itab === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    });
    $$('.insp-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.ipane !== name));
    if (name === 'overview') { loadCtxParts(); loadUsage(); }
    if (name === 'today' && typeof window.gmTodayRefresh === 'function') window.gmTodayRefresh(0);
    if (name === 'changes') syncChanges();
    if (name === 'tools') { syncTools(); syncSources(); watchTools(); }
    if (name === 'aside') loadAsides();
    if (name === 'plan') {
      // 切到计划页：清掉「计划有更新」的红点，并按当前会话最新计划重画
      $$('.insp-tab').forEach((b) => b.classList.remove('has-dot'));
      const ib = $('#btn-inspector');
      if (ib) ib.classList.remove('has-dot');
      if (typeof window.uiInspectorSyncPlan === 'function') window.uiInspectorSyncPlan();
    }
  }
  function setContext(ctx) {
    const bar = $('#insp-ctx-bar');
    const text = $('#insp-ctx-text');
    if (!bar || !text) return;
    const ring = $('#insp-ctx-ring');
    const pill = $('#insp-ctx-pill');
    const pctEl = $('#insp-ctx-pct');
    const usedEl = $('#insp-ctx-used');
    const limitEl = $('#insp-ctx-limit');
    const remainEl = $('#insp-ctx-remain');
    const setPct = (pct, level) => {
      if (ring) {
        ring.style.setProperty('--pct', String(pct));
        ring.classList.toggle('warn', level === 'warn');
        ring.classList.toggle('danger', level === 'danger');
      }
      if (pill) {
        pill.classList.toggle('warn', level === 'warn');
        pill.classList.toggle('danger', level === 'danger');
      }
    };
    if (!ctx) {
      bar.style.width = '0%';
      bar.classList.remove('warn', 'danger');
      setPct(0, '');
      if (pctEl) pctEl.textContent = '—';
      if (usedEl) usedEl.textContent = '—';
      if (limitEl) limitEl.textContent = '—';
      if (remainEl) remainEl.textContent = '—';
      if (pill) pill.textContent = '暂无数据';
      text.textContent = '还没有上下文数据。';
      if (insp && !insp.classList.contains('hidden') && activeTab === 'overview') loadCtxParts();
      return;
    }
    if (!ctx.limit) {
      bar.style.width = '0%';
      bar.classList.remove('warn', 'danger');
      setPct(0, '');
      if (pctEl) pctEl.textContent = '∞';
      if (usedEl) usedEl.textContent = fmt(ctx.used);
      if (limitEl) limitEl.textContent = '不限';
      if (remainEl) remainEl.textContent = '—';
      if (pill) pill.textContent = '不限';
      text.textContent = '上下文不限（窗口上限为 0）。';
      return;
    }
    const pct = Math.max(0, Math.min(100, Number(ctx.pct) || 0));
    const level = pct >= 90 ? 'danger' : (pct >= 70 ? 'warn' : '');
    bar.style.width = pct + '%';
    bar.classList.toggle('warn', level === 'warn');
    bar.classList.toggle('danger', level === 'danger');
    setPct(pct, level);
    const pctText = Math.round(pct) + '%';
    if (pctEl) pctEl.textContent = pctText;
    if (usedEl) usedEl.textContent = fmt(ctx.used);
    if (limitEl) limitEl.textContent = fmt(ctx.limit);
    if (remainEl) remainEl.textContent = fmt(ctx.remain);
    if (pill) pill.textContent = pctText + ' 已用';
    text.textContent = `已用 ${fmt(ctx.used)} / ${fmt(ctx.limit)}（${pctText}）\n`
      + `剩余 ${fmt(ctx.remain)} tokens`;
    // 会话数据往往晚于检查器打开：上下文一更新就顺手刷新构成，避免一直空着
    if (insp && !insp.classList.contains('hidden') && activeTab === 'overview') loadCtxParts();
  }
  window.uiInspectorSetContext = setContext;
  /* ---------- 概览：上下文分项 ---------- */
  function renderCtxParts(parts) {
    const box = $('#insp-ctx-parts');
    if (!box) return;
    if (!parts) { box.innerHTML = ''; return; }
    const rows = [['系统提示', parts.system], ['历史摘要', parts.summary], ['对话正文', parts.dialog], ['附件正文', parts.attachment],
      ['图片', parts.image], ];
    const total = Math.max(1, rows.reduce((s, r) => s + (Number(r[1]) || 0), 0));
    let html = '';
    let idx = 0;
    rows.forEach(([name, v]) => {
      const n = Number(v) || 0;
      if (!n) return;
      const w = Math.min(100, Math.round(n * 100 / total));
      html += '<div class="ctx-part" title="' + escapeHtml(name + ' · ' + fmt(n) + ' tokens（' + w + '%）') + '">'
        + '<span class="ctx-part-dot c' + (idx % 5) + '"></span>'
        + '<span class="ctx-part-name">' + name + '</span>'
        + '<span class="ctx-part-bar"><i style="width:' + w + '%"></i></span>'
        + '<span class="ctx-part-val">' + fmt(n) + '</span></div>';
      idx += 1;
    });
    box.innerHTML = html || '<p class="insp-text">本轮还没有可拆分的内容。</p>';
  }
  async function loadCtxParts() {
    const sid = currentSid();
    if (!sid) { renderCtxParts(null); return; }
    if (sid === ctxPartsSid && Date.now() - ctxPartsAt < 15000) return;
    try {
      const r = await api('/api/context/summary', { session_id: sid });
      ctxPartsSid = sid;
      ctxPartsAt = Date.now();
      renderCtxParts((r && r.context && r.context.parts) || null);
    } catch (e) {
      // 概览里的总量仍由 renderContextBar 提供，这里失败不打扰用户
    }
  }
  /* ---------- 工具：最近一条回复 + 实时刷新 ---------- */
  function lastAiMsg() {
    const rows = $$('#chat .msg.ai');
    return rows[rows.length - 1] || null;
  }
  function syncTools() {
    const el = $('#insp-tools');
    const list = $('#insp-tools-list');
    if (!el) return;
    if (list) list.innerHTML = '';
    const last = lastAiMsg();
    if (!last) {
      el.textContent = '还没有 AI 回复。';
      return;
    }
    const cards = Array.from(last.querySelectorAll('.tool-card'));
    el.textContent = cards.length
      ? `最近一条回复包含 ${cards.length} 个工具调用（点击条目在消息流中定位）。`
      : '最近一条回复没有工具调用。';
    if (!list) return;
    // 只列最近 12 个，避免一次回复几十个工具时把检查器撑爆
    cards.slice(-12).forEach((card) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'insp-tool';
      if (card.classList.contains('failed')) chip.classList.add('bad');
      else if (card.classList.contains('ok')) chip.classList.add('ok');
      const name = card.querySelector('.tool-name');
      const state = card.querySelector('.tool-state');
      const arg = card.querySelector('.tool-arg');
      const label = (name && name.textContent) || '工具';
      chip.textContent = label.trim();
      chip.title = [label, arg && arg.textContent, state && state.textContent]
        .map((s) => String(s || '').trim()).filter(Boolean).join(' · ');
      chip.onclick = () => {
        card.scrollIntoView({ block: 'center', behavior: GM_SMOOTH });
        card.classList.add('insp-flash');
        setTimeout(() => card.classList.remove('insp-flash'), 1200);
      };
      list.appendChild(chip);
    });
  }
  // 流式输出时工具卡会不断追加 / 改变状态：只在工具页且面板打开时刷新，
  // 250ms 防抖，避免每个 token 都重建一遍 DOM。
  function watchTools() {
    if (toolsWatch) return;
    const chat = $('#chat');
    if (!chat) return;
    let timer = 0;
    toolsWatch = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (activeTab !== 'tools' || !insp || insp.classList.contains('hidden')) return;
        syncTools();
      }, 250);
    });
    toolsWatch.observe(chat, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['class'],
    });
  }
  function inspSearchBox() {
    const boxes = $$('#chat .msg.ai .search-trace');
    return boxes[boxes.length - 1] || null;
  }
  function syncSources() {
    const list = $('#insp-sources');
    if (!list) return;
    list.innerHTML = '';
    const box = inspSearchBox();
    const items = box
      ? ((box._allItems && box._allItems.length) ? box._allItems : (box._readItems || []))
      : [];
    if (!items.length) {
      const p = document.createElement('p');
      p.className = 'insp-text';
      p.textContent = '最近一次回复没有联网来源。';
      list.appendChild(p);
      return;
    }
    items.slice(0, 12).forEach((it, i) => {
      const n = Number(it.n) || (i + 1);
      let host = String((it && it.site) || '');
      if (!host) {
        try { host = new URL(String((it && it.url) || '')).host; } catch (e) { host = ''; }
      }
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'insp-source';
      row.title = String((it && (it.title || it.url)) || '');
      const num = document.createElement('span');
      num.className = 'insp-source-n';
      num.textContent = String(n);
      const title = document.createElement('span');
      title.className = 'insp-source-t';
      title.textContent = String((it && it.title) || (it && it.url) || '未命名结果');
      const site = document.createElement('span');
      site.className = 'insp-source-s';
      site.textContent = host;
      row.appendChild(num);
      row.appendChild(title);
      row.appendChild(site);
      row.onclick = () => {
        if (typeof openSearchPanel === 'function') openSearchPanel(box, n);
      };
      list.appendChild(row);
    });
    if (items.length > 12) {
      const p = document.createElement('p');
      p.className = 'insp-text';
      p.textContent = `还有 ${items.length - 12} 条，点正文里的引用查看全部。`;
      list.appendChild(p);
    }
  }
  /* ---------- 用量：每次打开刷新，30 秒节流 ---------- */
  async function loadUsage() {
    const el = $('#insp-usage');
    if (!el || usageLoading) return;
    if (Date.now() - usageAt < 30000) return;
    usageLoading = true;
    if (!usageAt) el.innerHTML = '<p class="insp-text">读取中…</p>';
    try {
      const res = await fetch('/api/usage?mode=day&span=7', {
        headers: authHeaders(),
      });
      const data = await res.json();
      const s = (data && data.summary) || {};
      if (!Number(s.calls)) {
        el.innerHTML = '<p class="insp-text">近 7 天还没有用量记录。</p>';
        usageAt = Date.now();
        return;
      }
      const daily = Array.isArray(data.daily) ? data.daily : [];
      const max = daily.reduce((m, d) => Math.max(m, Number(d.total) || 0), 0);
      const bars = daily.map((d) => {
        const v = Number(d.total) || 0;
        const h = max > 0 ? Math.max(4, Math.round(v * 100 / max)) : 4;
        const lab = String(d.bucket || '').slice(5);
        return '<span class="insp-spark-bar" title="' + escapeHtml(lab + ' · ' + fmt(v) + ' tokens') + '">'
          + '<i style="height:' + h + '%"></i></span>';
      }).join('');
      const hit = Number(s.prompt) ? Math.round((Number(s.cached) || 0) * 1000 / Number(s.prompt)) / 10 : null;
      el.innerHTML = '<div class="insp-usage-top">'
        + '<div class="insp-usage-total"><b>' + fmt(s.total) + '</b><span>tokens</span></div>'
        + '<span class="insp-usage-badge">' + fmt(s.calls) + ' 次调用</span></div>'
        + (bars ? '<div class="insp-spark" aria-hidden="true">' + bars + '</div>' : '')
        + '<div class="insp-usage-grid">'
        + '<div><span>输入</span><b>' + fmt(s.prompt) + '</b></div>'
        + '<div><span>输出</span><b>' + fmt(s.completion) + '</b></div>'
        + '<div><span>缓存命中</span><b>' + (hit == null ? '—' : hit + '%') + '</b></div>'
        + '</div>';
      usageAt = Date.now();
    } catch (e) {
      el.innerHTML = '<p class="insp-text">读取失败：' + escapeHtml(String((e && e.message) || e)) + '</p>';
    } finally {
      usageLoading = false;
    }
  }
  function scrollToLastReply() {
    const last = lastAiMsg();
    if (!last) { toastSafe('还没有 AI 回复'); return; }
    last.scrollIntoView({ block: 'center', behavior: GM_SMOOTH });
  }
  /* ---------- 变更：待审查文件（复用 ide-core 的审阅状态） ---------- */
  function inspChangeItems() {
    const cur = currentSid();
    const out = [];
    const pool = ((typeof state !== 'undefined' && state.ideReview) || [])
      .concat((typeof state !== 'undefined' && state.ideReviewPending) || []);
    pool.forEach((it) => {
      if (!it || out.indexOf(it) >= 0) return;
      if (it.sid && cur && it.sid !== cur) return;
      if (typeof ideReviewItemStatus === 'function' && ideReviewItemStatus(it) !== 'pending') return;
      out.push(it);
    });
    return out;
  }
  function syncChanges() {
    const items = inspChangeItems();
    setTabBadge('changes', items.length);
    const sig = items.map((it) => [it.path, it.adds || 0, it.dels || 0, (it.tokens || []).length].join(':')).join('|');
    if (sig === changesSig) return;
    changesSig = sig;
    const list = $('#insp-changes-list');
    const hint = $('#insp-changes-hint');
    const foot = $('#insp-changes-foot');
    if (!list) return;
    list.innerHTML = '';
    if (hint) {
      hint.textContent = items.length
        ? `本轮有 ${items.length} 个文件待审查（点文件名查看 diff）`
        : '本轮还没有待审查的文件。';
    }
    if (foot) foot.classList.toggle('hidden', !items.length);
    items.forEach((it) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'insp-change';
      row.title = it.path || '';
      const main = document.createElement('span');
      main.className = 'insp-change-main';
      const name = document.createElement('span');
      name.className = 'insp-change-name';
      name.textContent = String(it.path || '').split('/').pop() || '(未命名)';
      const path = document.createElement('span');
      path.className = 'insp-change-path';
      path.textContent = it.path || '';
      main.appendChild(name);
      main.appendChild(path);
      const stat = document.createElement('span');
      stat.className = 'insp-change-stat';
      const add = document.createElement('b');
      add.className = 'add';
      add.textContent = '+' + (Number(it.adds) || 0);
      const del = document.createElement('b');
      del.className = 'del';
      del.textContent = '−' + (Number(it.dels) || 0);
      stat.appendChild(add);
      stat.appendChild(del);
      row.appendChild(main);
      row.appendChild(stat);
      const token = it.baseToken || (it.tokens || [])[0];
      row.onclick = () => {
        if (token && typeof reviewOpenFor === 'function') reviewOpenFor(it.path, token);
      };
      list.appendChild(row);
    });
  }
  async function settleChanges(action) {
    const items = inspChangeItems();
    if (!items.length) return;
    let loadErr = null;
    if (typeof ideReviewSettleAll !== 'function' && typeof window.gmLoadGroup === 'function') {
      try { await window.gmLoadGroup('review'); } catch (e) { loadErr = e; }
    }
    if (typeof ideReviewSettleAll !== 'function') {
      const msg = loadErr ? ('变更审阅加载失败：' + ((loadErr && loadErr.message) || loadErr)) : '变更审阅还没加载';
      if (typeof toast === 'function') {
        toast(msg, 'error', { action: { label: '重试', run: () => { settleChanges(action); } } });
      } else {
        toastSafe(msg);
      }
      return;
    }
    await ideReviewSettleAll(action, items);
    syncChanges();
  }
  // ide-core 在提示栏刷新 / 收起时通知这里，保证点过「稍后处理」后仍能回看
  window.uiInspectorRefreshChanges = syncChanges;
  /* ---------- 旁注（历史划词提问） ---------- */
  function fmtAsideTime(ts) {
    const n = Number(ts) || 0;
    if (!n) return '';
    const d = new Date(n * 1000);
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function openAsideThread(t, ev) {
    if (!window.AskKit) { toastSafe('问答面板未加载，请刷新页面'); return; }
    const sid = currentSid();
    const sel = (t && t.selection) || {};
    const rect = (ev && ev.currentTarget) ? ev.currentTarget.getBoundingClientRect() : null;
    window.AskKit.open({
      scope: 'session:' + sid, source: 'chat', threadId: t.id, selection: sel, includeMessage: !!t.include_message,
      messageText: t.message_text || '', anchor: t.anchor || sel.text || '',
      label: (sel.msg_index != null) ? ('对话 · #' + sel.msg_index) : '旁注', quote: t.title || sel.text || '', title: '划词问答',
      rect, onQuote: (text) => {
        if (typeof addQuote === 'function') addQuote(text, '旁注');
        else toastSafe('当前界面不支持引用');
      }, onCapture: (qa, r) => {
        if (typeof window.asideCapture !== 'function') {
          toastSafe('笔记面板未加载，请刷新页面');
          return;
        }
        window.asideCapture(sel.text || t.title || '', qa.history, sel, r);
      },
    });
  }
  function renderAsides(threads) {
    const box = $('#insp-asides');
    const hint = $('#insp-asides-hint');
    if (!box) return;
    box.innerHTML = '';
    if (!threads.length) {
      if (hint) hint.textContent = '这个会话还没有旁注。在对话里划选文字 → 提问。';
      return;
    }
    if (hint) hint.textContent = `共 ${threads.length} 条旁注（左侧最新，点击回看）`;
    threads.forEach((t) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'insp-aside';
      b.dataset.tid = t.id;
      const title = document.createElement('span');
      title.className = 'insp-aside-t';
      title.textContent = t.title || '旁注';
      const q = document.createElement('span');
      q.className = 'insp-aside-q';
      const hist = t.history || [];
      const lastQ = (hist.length && hist[hist.length - 1].q) || (t.selection && t.selection.text) || '';
      q.textContent = String(lastQ).replace(/\s+/g, ' ').slice(0, 90);
      const meta = document.createElement('span');
      meta.className = 'insp-aside-meta';
      meta.textContent = `${hist.length} 轮 · ${fmtAsideTime(t.updated_at || t.created_at)}`;
      b.appendChild(title);
      b.appendChild(q);
      b.appendChild(meta);
      b.onclick = (ev) => openAsideThread(t, ev);
      box.appendChild(b);
    });
  }
  async function loadAsides() {
    const box = $('#insp-asides');
    const hint = $('#insp-asides-hint');
    if (!box) return;
    const sid = currentSid();
    if (!sid) {
      box.innerHTML = '';
      if (hint) hint.textContent = '先打开一个会话，划选文字提问后会显示在这里。';
      return;
    }
    if (hint) hint.textContent = '读取中…';
    try {
      const res = await fetch('/api/ask/threads', {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ op: 'list', scope: 'session:' + sid, source: 'chat' }),
      });
      const data = await res.json();
      const threads = ((data && data.threads) || []).filter((t) => (t.source || 'chat') === 'chat')
        .sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
      renderAsides(threads);
    } catch (e) {
      box.innerHTML = '';
      if (hint) hint.textContent = '读取失败：' + ((e && e.message) || e);
    }
  }
  // 切会话时由 aside.js 调用：旁注线程跟着会话走，列表要重新拉
  window.uiInspectorRefreshAsides = () => {
    if (activeTab === 'aside' && insp && !insp.classList.contains('hidden')) loadAsides();
  };
  /* ---------- 打开 / 收起 / 宽度 ---------- */
  /** 窄屏（检查器为底部抽屉）时显示遮罩；大屏保持原样。 */
  function syncInspBackdrop(open) {
    if (!inspBackdrop) return;
    inspBackdrop.classList.toggle('hidden', !(open && window.innerWidth <= 900));
  }
  function setInspOpen(open, tab) {
    if (!insp) return;
    const next = !!open && inspAllowed();
    inspWanted = next;
    try { localStorage.setItem(INSP_OPEN_KEY, next ? '1' : '0'); } catch (e) { /* 隐私模式 */ }
    insp.classList.toggle('hidden', !next);
    syncInspBackdrop(next);
    if (inspBtn) {
      inspBtn.classList.toggle('is-on', next);
      inspBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
    }
    if (!next) return;
    selectTab(tab || activeTab);
    if (!window.__lastContext) setContext(null);
    loadCtxParts();
    loadUsage();
  }
  function openInspector(tab) {
    if (!insp) return;
    if (!inspAllowed()) {
      toastSafe('检查器只在 Solo / IDE 模式可用');
      return;
    }
    // 检查器与搜索侧栏共用右侧空间：宽屏下搜索面板是 fixed 抽屉，会和检查器重叠，
    // 所以打开检查器时一律收起搜索面板，避免右栏两块内容互相遮挡。
    if (typeof closeSearchPanel === 'function') closeSearchPanel();
    // 笔记停靠和检查器抢同一块右侧空间：先收起笔记（全屏时同理）
    const nm = document.querySelector('#notes-modal');
    if (nm && !nm.classList.contains('hidden') && typeof closeNotesModal === 'function') {
      try { closeNotesModal(); } catch (e) { /* 笔记是可选面板 */ }
    }
    setInspOpen(true, tab);
  }
  function closeInspector() {
    if (!insp) return;
    setInspOpen(false);
  }
  function toggleInspector() {
    if (!insp) return;
    if (insp.classList.contains('hidden')) openInspector();
    else closeInspector();
  }
  // 模式切换：检查器只在 Solo / IDE 出现；离开时只隐藏，不覆盖用户的开合记忆
  function syncInspectorMode() {
    if (!insp) return;
    const allowed = inspAllowed();
    if (inspBtn) inspBtn.style.display = allowed ? '' : 'none';
    if (!allowed) {
      insp.classList.add('hidden');
      if (inspBtn) {
        inspBtn.classList.remove('is-on');
        inspBtn.setAttribute('aria-expanded', 'false');
      }
      return;
    }
    if (inspWanted) setInspOpen(true);
    else {
      insp.classList.add('hidden');
      if (inspBtn) {
        inspBtn.classList.remove('is-on');
        inspBtn.setAttribute('aria-expanded', 'false');
      }
    }
  }
  // 宽度拖拽：压在左边框上，向左拖变宽；双击恢复 320
  (function setupInspectorResizer() {
    const rz = $('#insp-resizer');
    if (!rz || !insp) return;
    let drag = null;
    rz.addEventListener('mousedown', (e) => {
      if (window.innerWidth <= 900) return;
      e.preventDefault();
      drag = { x: e.clientX, w: insp.getBoundingClientRect().width };
      rz.classList.add('dragging');
      document.body.style.userSelect = 'none';
    });
    document.addEventListener('mousemove', (e) => {
      if (!drag) return;
      applyInspWidth(drag.w - (e.clientX - drag.x));
    });
    document.addEventListener('mouseup', () => {
      if (!drag) return;
      drag = null;
      rz.classList.remove('dragging');
      document.body.style.userSelect = '';
      saveInspWidth();
    });
    rz.addEventListener('dblclick', () => {
      applyInspWidth(INSP_W.def);
      saveInspWidth();
    });
    window.addEventListener('resize', () => {
      const cur = parseInt(insp.style.getPropertyValue('--insp-w'), 10);
      if (cur) applyInspWidth(cur);
      syncInspBackdrop(!insp.classList.contains('hidden'));
    });
  })();
  if (inspBtn) inspBtn.onclick = toggleInspector;
  const closeBtn = $('#insp-close');
  if (closeBtn) closeBtn.onclick = closeInspector;
  if (inspBackdrop) inspBackdrop.onclick = closeInspector;
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!insp || insp.classList.contains('hidden') || window.innerWidth > 900) return;
    // 有更高层弹窗时让弹窗先处理 Esc，别把检查器一起关掉
    if (typeof window.gmAnyDialogOpen === 'function' && window.gmAnyDialogOpen()) return;
    closeInspector();
  });
  // 页签：点击 + 左右方向键切换（tablist 键盘语义）
  const inspTabs = $$('.insp-tab');
  inspTabs.forEach((b, i) => {
    b.onclick = () => selectTab(b.dataset.itab);
    b.onkeydown = (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const step = e.key === 'ArrowRight' ? 1 : -1;
      const next = inspTabs[(i + step + inspTabs.length) % inspTabs.length];
      next.focus();
      selectTab(next.dataset.itab);
    };
  });
  const ctxMore = $('#insp-ctx-more');
  if (ctxMore) ctxMore.onclick = () => { if (typeof openCtxDetail === 'function') openCtxDetail(); };
  const usageMore = $('#insp-usage-more');
  if (usageMore) usageMore.onclick = () => {
    if (typeof openUsage === 'function') { openUsage('day7'); return; }
    // 用量面板随 settings 分组按需加载（UX-01）：首次点击先拉取再打开
    if (typeof window.gmLoadGroup === 'function') {
      window.gmLoadGroup('settings').then(() => {
        if (typeof window.gmBindSettingsRuntime === 'function') window.gmBindSettingsRuntime();
        if (typeof openUsage === 'function') openUsage('day7');
      }).catch((e) => {
        if (typeof toast === 'function') {
          toast('用量模块加载失败：' + ((e && e.message) || e), 'error', {
            action: { label: '重试', run: () => { if (usageMore) usageMore.click(); } },
          });
        }
      });
    }
  };
  const trajMore = $('#insp-traj-more');
  if (trajMore) {
    trajMore.onclick = () => {
      if (typeof openTrajectory === 'function') openTrajectory();
    };
  }
  const toolsMore = $('#insp-tools-more');
  if (toolsMore) toolsMore.onclick = scrollToLastReply;
  const keepBtn = $('#insp-changes-keep');
  if (keepBtn) keepBtn.onclick = () => settleChanges('accept');
  const undoBtn = $('#insp-changes-undo');
  if (undoBtn) undoBtn.onclick = () => settleChanges('undo');
  // Ctrl/⌘ + Shift + U：切换检查器（只在 Solo / IDE 生效）
  document.addEventListener('keydown', (e) => {
    if (typeof hkHit !== 'function') return;
    const hit = hkHit(e, ['global']);
    if (!hit || hit.id !== 'global.inspector') return;
    const modal = $('#modal');
    if (modal && !modal.classList.contains('hidden')) return;
    if (!inspAllowed()) return;
    e.preventDefault();
    toggleInspector();
  });
  // 首屏上下文数据由 chat.js 的 renderContextBar 缓存到 window.__lastContext
  if (window.__lastContext) setContext(window.__lastContext);
  syncChanges();
  syncInspectorMode();
  /* ---------------- 设置入口 ---------------- */
  window.gmOpenSettings = function (opts) {
    if (typeof openModal !== 'function') return;
    if (typeof opts === 'string') openModal({ tab: opts });
    else openModal(opts);
  };
  const settingsBtn = $('#btn-settings');
  if (settingsBtn) settingsBtn.onclick = () => window.gmOpenSettings();
  // 插件市场脚本按需加载，入口先在这里兜底绑定（hall-plugins.js 加载后会覆盖为同一行为）
  const pluginsBtn = $('#btn-plugins');
  if (pluginsBtn) {
    pluginsBtn.onclick = () => {
      if (typeof setUiMode === 'function') setUiMode('plugins');
      else if (typeof applyUiMode === 'function') applyUiMode('plugins');
    };
  }
  /* ---------------- 工作台「更多」浮层 ---------------- */
  let _workMoreBound = false;
  // 工作台面板是惰性挂载的：脚本刚加载时 DOM 还不存在，挂载后（gm:panel-mounted）要重新绑定按钮。
  function bindWorkMoreMenu() {
    const btn = $('#work-more-btn');
    const menu = $('#work-more-menu');
    if (!btn || !menu) return;
    const setOpen = (open) => {
      menu.classList.toggle('hidden', !open);
      btn.classList.toggle('is-open', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    btn.onclick = (e) => {
      e.stopPropagation();
      setOpen(menu.classList.contains('hidden'));
    };
    if (_workMoreBound) return;
    _workMoreBound = true;
    document.addEventListener('click', (e) => {
      if (menu.classList.contains('hidden')) return;
      const t = e.target;
      if (t && t.closest && (t.closest('#work-more-menu') || t.closest('#work-more-btn'))) return;
      setOpen(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !menu.classList.contains('hidden')) setOpen(false);
    });
    // 点菜单里的任一工具后自动收起（原按钮事件不受影响）
    menu.addEventListener('click', (e) => {
      if (e.target && e.target.closest && e.target.closest('button')) setOpen(false);
    });
  }
  bindWorkMoreMenu();
  document.addEventListener('gm:panel-mounted', (e) => {
    if (e.detail && e.detail.id === 'work-panel') bindWorkMoreMenu();
  });
  /* ---------------- 无障碍：对话框语义 / 图标按钮名称 / 焦点陷阱 ---------------- */
  const DIALOGS = [['#modal', '设置'], ['#review-modal', '变更审阅'], ['#usage-modal', '用量统计'], ['#ctx-modal', '上下文与压缩'],
    ['#kb-modal', '知识库'], ['#notes-modal', '笔记'], ['#rollback-modal', '回滚确认'], ['#hk-panel', '快捷键'],
    ['#work-modal', '工作台弹窗'], ['#trajectory-modal', '轨迹'], ['#session-search-modal', '搜索会话'], ['#palette', '命令面板'], ];
  DIALOGS.forEach(([sel, label]) => {
    const el = $(sel);
    if (!el) return;
    const existing = el.getAttribute('role');
    if (!existing) el.setAttribute('role', 'dialog');
    // role=presentation 的根节点只做遮罩，对话框语义在内部面板上，不要重复标注
    if (existing === 'presentation') return;
    if (!el.getAttribute('aria-modal')) el.setAttribute('aria-modal', 'true');
    if (!el.getAttribute('aria-label')) el.setAttribute('aria-label', label);
  });
  function openDialog() {
    for (const [sel] of DIALOGS) {
      const el = $(sel);
      if (el && !el.classList.contains('hidden')) return el;
    }
    return null;
  }
  // 给全局单键快捷方式用：任一弹层 / 确认框 / 命令面板打开时都不应响应。
  function anyDialogOpen() {
    for (const [sel] of DIALOGS) {
      const el = $(sel);
      if (!el || el.classList.contains('hidden')) continue;
      if (el.getClientRects().length) return true;
    }
    const mask = document.querySelector('.cf-mask');
    return !!(mask && mask.getClientRects().length);
  }
  window.gmAnyDialogOpen = anyDialogOpen;
  // Tab / Shift+Tab 在打开的弹窗内循环；不改变任何弹窗自己的关闭逻辑
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const dlg = openDialog();
    if (!dlg) return;
    const focusables = Array.from(dlg.querySelectorAll(
      'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
    )).filter((el) => el.getClientRects().length);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (!dlg.contains(active)) { e.preventDefault(); first.focus(); return; }
    if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
  }, true);
  // 纯图标按钮补可读名称：优先用 title 的第一段
  function nameIconButtons(root) {
    $$('button', root).forEach((b) => {
      if (b.getAttribute('aria-label')) return;
      if ((b.textContent || '').trim()) return;
      const t = (b.getAttribute('title') || '').split('：')[0].trim();
      if (t) b.setAttribute('aria-label', t.slice(0, 40));
    });
  }
  nameIconButtons(document);
  if (window.requestIdleCallback) requestIdleCallback(() => nameIconButtons(document), { timeout: 2000 });
  else setTimeout(() => nameIconButtons(document), 800);
  window.uiShell = { openInspector, closeInspector, toggleInspector, syncTopbar, selectTab };
})();
