'use strict';
/* ============================================================
   新会话首屏交互（#empty.nh）
   ------------------------------------------------------------
   index.html 只放结构；这里负责：
   · 时段问候 / 真实状态（模型、会话、项目）
   · 「灵感 / 继续 / 项目」分段切换：滑动指示器 + 面板高度过渡
   · 灵感卡片：只填入草稿，不直接发送；项目型卡片先补齐项目与 Agent
   · 继续：上次会话 + 最近会话（含运行 / 未读 / 待处理状态）
   · 项目：从会话沙箱派生最近项目，选中即开启 Agent
   · 模板必填槽校验（window.nhCheckTemplate，send.js 发送前调用）
   chat.js 的 bindChips() 会在首屏插入后调用 window.gmHomeBind(root)。
   ============================================================ */
(function () {
  const NH = {
    root: null, hTimer: 0, greetTimer: 0, recentAll: false, recentSig: '', projectSig: '',
    resumeId: '', menu: null, menuCleanup: null,
  };
  function q(sel, root) { return (root || document).querySelector(sel); }
  function qa(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function greeting() {
    const h = new Date().getHours();
    if (h < 5) return '夜深了';
    if (h < 11) return '早上好';
    if (h < 13) return '中午好';
    if (h < 18) return '下午好';
    if (h < 23) return '晚上好';
    return '夜深了';
  }
  function relTime(sec) {
    const t = Number(sec) || 0;
    if (!t) return '';
    const diff = Date.now() / 1000 - t;
    if (diff < 60) return '刚刚';
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
    if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
    if (diff < 172800) return '昨天';
    const d = new Date(t * 1000);
    return (d.getMonth() + 1) + '-' + d.getDate();
  }
  function basename(p) {
    const parts = String(p || '').split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }
  function normPath(p) { return String(p || '').trim().toLowerCase(); }
  function currentSession() {
    return (state.sessions.sessions || []).find(function (s) {
      return s && s.id === state.sessions.current;
    }) || null;
  }
  /* 当前会话（真实会话 / 草案）的 Agent 设置：草案只在本地，首次发送时落库。 */
  function targetAgent() {
    const s = currentSession();
    if (s) return s;
    if (!state.draftAgent) state.draftAgent = { enabled: false, sandbox: '' };
    return state.draftAgent;
  }
  function projectPath() { return String(targetAgent().sandbox || '').trim(); }
  function projectName() { return projectPath() ? basename(projectPath()) : ''; }
  function agentEnabled() {
    const s = currentSession();
    return s ? !!s.agent_enabled : !!targetAgent().enabled;
  }
  function hasChatKey() { return !!String(((state.config || {}).chat_api_key) || '').trim(); }
  function isMac() {
    return /Mac|iPhone|iPad/.test((navigator.platform || '') + ' ' + (navigator.userAgent || ''));
  }
  function statusOf(s) {
    if (typeof sessionStatusOf === 'function') return sessionStatusOf(s) || { kind: '' };
    return { kind: '' };
  }
  function statusLabel(st) {
    switch (st.kind) {
      case 'pending-approval': return '待批准';
      case 'pending-ask': return '待回答';
      case 'streaming': return '生成中';
      case 'unread': return '有新回复';
      default: return '';
    }
  }
  function liveCount() {
    const list = state.sessions.sessions || [];
    return list.filter(function (s) {
      return typeof sessionLive === 'function' && sessionLive(s);
    }).length;
  }
  /* ---------------- 顶部状态 ---------------- */
  function renderMeta(root) {
    const box = q('#nh-meta', root);
    if (!box) return;
    box.textContent = '';
    const cfg = state.config || {};
    const model = String(cfg.chat_model || cfg.model || '').trim();
    const all = state.sessions.sessions || [];
    const unread = all.filter(function (s) {
      return typeof sessionUnread === 'function' && sessionUnread(s);
    }).length;
    const items = [{
        role: 'model', text: hasChatKey() ? (model || '未配置模型') : '未配置密钥',
        cls: hasChatKey() ? (model ? 'is-accent' : '') : 'is-warn', title: hasChatKey() ? '查看 / 切换模型' : '去填写聊天 API 密钥',
      }, {
        role: 'sessions', text: all.length + ' 条会话' + (unread ? ' · ' + unread + ' 未读' : ''), cls: '', title: '查看全部会话',
      }, {
        role: 'project', text: projectPath() ? '项目 · ' + projectName() : '未选项目',
        cls: projectPath() ? 'is-strong' : 'is-muted', title: projectPath() ? ('当前项目：' + projectPath()) : '选择项目目录',
      }, ];
    items.forEach(function (it) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nh-chip' + (it.cls ? ' ' + it.cls : '');
      b.textContent = it.text;
      b.title = it.title;
      b.dataset.nhAct = it.role;
      if (it.role === 'project') b.setAttribute('aria-haspopup', 'menu');
      if (it.role === 'model') b.setAttribute('aria-haspopup', 'dialog');
      b.addEventListener('click', function () { onChip(root, b, it.role); });
      box.appendChild(b);
    });
  }
  function onChip(root, anchor, role) {
    if (role === 'model') {
      if (window.gmOpenSettings) window.gmOpenSettings({ tab: 'chat' });
      return;
    }
    if (role === 'sessions') {
      activate(root, 'recent');
      NH.recentSig = '';
      renderResume(root);
      renderRecent(root, true);
      return;
    }
    if (role === 'project') openProjectMenu(anchor);
  }
  function renderState(root) {
    const el = q('#nh-state', root);
    const kicker = q('.nh-kicker', root);
    if (!el) return;
    let text = '就绪';
    let cls = '';
    if (!hasChatKey()) { text = '未配置密钥'; cls = 'is-warn'; }
    else if (navigator.onLine === false) { text = '网络已断开'; cls = 'is-bad'; }
    else {
      const live = liveCount();
      if (live) { text = '后台生成中 ' + live; cls = 'is-live'; }
    }
    if (el.textContent !== text) el.textContent = text;
    if (kicker) {
      kicker.classList.toggle('is-warn', cls === 'is-warn');
      kicker.classList.toggle('is-bad', cls === 'is-bad');
      kicker.classList.toggle('is-live', cls === 'is-live');
    }
    // 空态大图跟随同一份真实状态：断网 = 担心，后台生成 = 工作，其余（含未配置密钥）= 在场。
    // 未配置密钥是配置状态，不是错误；不要用“担心”的脸给新用户施压。
    // 用户正在输入时不要覆盖“注意”：空态刷新（焦点 / 可见性 / 配置）可能比输入事件晚到。
    const av = q('[data-nh-avatar] .avatar', root);
    const input = document.getElementById('input');
    const typing = !!(input && document.activeElement === input);
    const stayAware = typing && av && av.dataset.state === 'aware';
    if (av && !stayAware && typeof window.gmAvatarState === 'function') {
      const ava = cls === 'is-live' ? 'working'
        : cls === 'is-bad' ? 'concerned' : 'resting';
      window.gmAvatarState(ava, { av: av });
    }
  }
  /* ---------------- 继续 ---------------- */
  function otherSessions() {
    return (state.sessions.sessions || []).filter(function (s) {
      return s && s.id && s.id !== state.sessions.current;
    });
  }
  function recentSessions() {
    return otherSessions().sort(function (a, b) {
      const pa = a.pinned ? 1 : 0;
      const pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0);
    });
  }
  function lastSession() {
    return otherSessions().sort(function (a, b) {
      return (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0);
    })[0] || null;
  }
  function renderResume(root) {
    const btn = q('#nh-resume', root);
    if (!btn) return;
    const s = lastSession();
    NH.resumeId = s ? s.id : '';
    if (!s) { btn.hidden = true; return; }
    btn.hidden = false;
    const title = q('#nh-resume-title', root);
    const sub = q('#nh-resume-sub', root);
    if (title) title.textContent = s.title || '未命名会话';
    const bits = [];
    const rel = relTime(s.updated_at);
    if (rel) bits.push(rel);
    const n = Number(s.msg_total || 0);
    if (n) bits.push(n + ' 条消息');
    if (s.sandbox_name) bits.push(String(s.sandbox_name));
    if (sub) sub.textContent = bits.join(' · ');
  }
  function renderRecent(root, force) {
    const box = q('#nh-recent', root);
    if (!box) return;
    const blank = q('#nh-recent-blank', root);
    const more = q('#nh-recent-more', root);
    const list = recentSessions();
    const shown = NH.recentAll ? list : list.slice(0, 8);
    const sig = shown.map(function (s) {
      const st = statusOf(s);
      return [s.id, s.title || '', s.updated_at || 0, s.pinned ? 1 : 0, s.msg_total || 0, st.kind].join(':');
    }).join('|') + '|' + (state.sessions.current || '') + '|' + NH.recentAll;
    renderMore(more, list);
    if (!force && sig === NH.recentSig && box.childElementCount) return;
    NH.recentSig = sig;
    box.textContent = '';
    if (!shown.length) {
      if (blank) {
        blank.hidden = false;
        blank.textContent = (state.sessions.sessions || []).length
          ? '当前会话是空的；历史会话会显示在这里。'
          : '还没有历史会话，先从一个想法开始。';
      }
    } else if (blank) {
      blank.hidden = true;
    }
    shown.forEach(function (s) { box.appendChild(recentItem(s)); });
  }
  function renderMore(more, list) {
    if (!more) return;
    if (list.length <= 8) { more.hidden = true; return; }
    more.hidden = false;
    more.textContent = NH.recentAll
      ? '收起（共 ' + list.length + ' 条）'
      : '查看全部 ' + list.length + ' 条';
  }
  function recentItem(s) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'nh-recent-item';
    const st = statusOf(s);
    const dot = document.createElement('span');
    dot.className = 'nh-recent-dot' + (st.kind ? ' is-' + st.kind : '');
    const body = document.createElement('span');
    body.className = 'nh-recent-body';
    const title = document.createElement('span');
    title.className = 'nh-recent-title';
    title.textContent = s.title || '新对话';
    const sub = document.createElement('span');
    sub.className = 'nh-recent-sub';
    const bits = [];
    const label = statusLabel(st);
    if (label) bits.push(label);
    const rel = relTime(s.updated_at);
    if (rel) bits.push(rel);
    const n = Number(s.msg_total || (Array.isArray(s.messages) ? s.messages.length : 0)) || 0;
    if (n) bits.push(n + ' 条消息');
    if (s.sandbox_name) bits.push(String(s.sandbox_name));
    sub.textContent = bits.join(' · ');
    body.appendChild(title);
    body.appendChild(sub);
    const go = document.createElement('span');
    go.className = 'nh-recent-go';
    go.textContent = '→';
    go.setAttribute('aria-hidden', 'true');
    b.appendChild(dot);
    b.appendChild(body);
    b.appendChild(go);
    b.addEventListener('click', function () {
      if (typeof selectSession === 'function') selectSession(s.id);
    });
    spot(b);
    return b;
  }
  /* ---------------- 项目 ---------------- */
  function projectGroups() {
    const map = new Map();
    function add(path, name, s) {
      const key = normPath(path);
      if (!key) return;
      let g = map.get(key);
      if (!g) {
        g = { key: key, path: path, name: name || basename(path), count: 0, last: 0, live: false };
        map.set(key, g);
      }
      if (name) g.name = name;
      if (s) {
        g.count += 1;
        g.last = Math.max(g.last, Number(s.updated_at) || 0);
        if (typeof sessionLive === 'function' && sessionLive(s)) g.live = true;
      }
    }
    (state.sessions.sessions || []).forEach(function (s) {
      if (!s) return;
      const p = String(s.sandbox || '').trim();
      if (p) add(p, s.sandbox_name || basename(p), s);
    });
    const cur = projectPath();
    if (cur && !map.has(normPath(cur))) add(cur, basename(cur), null);
    const ck = normPath(cur);
    return Array.from(map.values()).sort(function (a, b) {
      if ((a.key === ck) !== (b.key === ck)) return a.key === ck ? -1 : 1;
      return b.last - a.last;
    });
  }
  function renderProjects(root, force) {
    const box = q('#nh-projects', root);
    if (!box) return;
    const blank = q('#nh-projects-blank', root);
    const list = projectGroups();
    const sig = list.map(function (g) {
      return [g.key, g.name, g.count, g.last, g.live ? 1 : 0].join(':');
    }).join('|') + '|' + normPath(projectPath());
    if (!force && sig === NH.projectSig && box.childElementCount) return;
    NH.projectSig = sig;
    box.textContent = '';
    if (!list.length) {
      if (blank) blank.hidden = false;
      return;
    }
    if (blank) blank.hidden = true;
    list.slice(0, 8).forEach(function (g) { box.appendChild(projectRow(g)); });
  }
  function projectRow(g) {
    const isCurrent = normPath(projectPath()) === g.key;
    const wrap = document.createElement('div');
    wrap.className = 'nh-project' + (isCurrent ? ' is-current' : '');
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'nh-project-main';
    main.title = g.path;
    const dot = document.createElement('span');
    dot.className = 'nh-recent-dot' + (g.live ? ' is-streaming' : '');
    const body = document.createElement('span');
    body.className = 'nh-project-body';
    const name = document.createElement('span');
    name.className = 'nh-project-name';
    name.textContent = g.name || basename(g.path);
    const path = document.createElement('span');
    path.className = 'nh-project-path';
    path.textContent = g.path;
    const sub = document.createElement('span');
    sub.className = 'nh-project-sub';
    const bits = [];
    if (isCurrent) bits.push('当前项目');
    if (g.count) bits.push(g.count + ' 个会话');
    const rel = relTime(g.last);
    if (rel) bits.push(rel);
    sub.textContent = bits.join(' · ');
    body.appendChild(name);
    body.appendChild(path);
    body.appendChild(sub);
    main.appendChild(dot);
    main.appendChild(body);
    main.addEventListener('click', function () { useProject(g.path, false); });
    spot(main);
    const ide = document.createElement('button');
    ide.type = 'button';
    ide.className = 'nh-project-ide';
    ide.title = '在 IDE 打开这个项目';
    ide.innerHTML = '<svg class="ic"><use href="#i-code"/></svg><span>IDE</span>';
    ide.addEventListener('click', function () { useProject(g.path, true); });
    wrap.appendChild(main);
    wrap.appendChild(ide);
    return wrap;
  }
  async function useProject(path, openIde) {
    try {
      await applyProject(path);
      if (openIde && typeof setUiMode === 'function') {
        setUiMode('ide');
      } else {
        toast('已切换到项目：' + basename(path) + '（Agent 已开启）');
        focusComposer();
      }
      return true;
    } catch (e) {
      toast('切换项目失败：' + (e && e.message ? e.message : e), 'error');
      return false;
    }
  }
  /* 把项目写进当前会话 / 草案，并确保 Agent 开启。 */
  async function applyProject(path) {
    const clean = String(path || '').trim();
    const s = currentSession();
    if (!s) {
      if (!state.draftAgent) state.draftAgent = { enabled: false, sandbox: '' };
      state.draftAgent.sandbox = clean;
      state.draftAgent.enabled = true;
      if (typeof syncAgentUI === 'function') syncAgentUI();
    } else {
      const r = await api('/api/session/agent', {
        id: s.id, sandbox: clean, agent_enabled: true,
      });
      if (r && r.ok === false) throw new Error(r.error || '设置失败');
      if (typeof applySessions === 'function') applySessions(r);
      else if (typeof renderSessions === 'function') renderSessions();
      if (typeof syncAgentUI === 'function') syncAgentUI();
    }
    if (typeof window.gmHomeRefresh === 'function') window.gmHomeRefresh();
  }
  async function pickProjectThen(after) {
    if (typeof pickSandbox !== 'function') {
      toast('目录选择器还没加载好，请稍后再试', 'error');
      return;
    }
    const picked = await pickSandbox();
    if (!picked) return;
    try {
      await applyProject(picked);
      if (typeof after === 'function') after(picked);
    } catch (e) {
      toast('开启 Agent 失败：' + (e && e.message ? e.message : e), 'error');
    }
  }
  function openProjectMenu(anchor) {
    const groups = projectGroups().slice(0, 5);
    const items = groups.map(function (g) {
      return {
        label: g.name || basename(g.path), hint: g.path, checked: normPath(projectPath()) === g.key,
        run: function () { useProject(g.path, false); },
      };
    });
    items.push({ label: '浏览目录…', hint: '选择新的项目目录', run: function () { pickProjectThen(); } });
    if (projectPath()) {
      items.push({
        label: '清除当前项目', hint: 'Agent 仍保持开启', run: function () {
          applyProject('').then(function () { toast('已清除项目'); }).catch(function (e) { toast('清除失败：' + e, 'error'); });
        },
      });
    }
    openMenu(anchor, items);
  }
  /* ---------------- 弹出菜单 ---------------- */
  function closeMenu() {
    if (NH.menuCleanup) { NH.menuCleanup(); NH.menuCleanup = null; }
    if (NH.menu && NH.menu.parentNode) NH.menu.parentNode.removeChild(NH.menu);
    NH.menu = null;
  }
  function openMenu(anchor, items) {
    closeMenu();
    if (!anchor || !items || !items.length) return;
    const menu = document.createElement('div');
    menu.className = 'nh-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '选择操作');
    items.forEach(function (it) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nh-menu-item';
      b.setAttribute('role', 'menuitem');
      if (it.checked) b.classList.add('is-checked');
      const strong = document.createElement('strong');
      strong.textContent = (it.checked ? '✓ ' : '') + it.label;
      b.appendChild(strong);
      if (it.hint) {
        const em = document.createElement('em');
        em.textContent = it.hint;
        b.appendChild(em);
      }
      b.addEventListener('click', function () {
        closeMenu();
        if (typeof it.run === 'function') it.run();
      });
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.left = '0px';
    menu.style.top = '0px';
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    let left = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8));
    let top = r.bottom + 6;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    NH.menu = menu;
    const onDown = function (e) {
      if (!menu.contains(e.target) && e.target !== anchor) closeMenu();
    };
    const onKey = function (e) {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      closeMenu();
      if (anchor && anchor.focus) anchor.focus();
    };
    const onMove = function () { closeMenu(); };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    NH.menuCleanup = function () {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
    const first = menu.querySelector('button');
    if (first) first.focus();
  }
  /* ---------------- 灵感卡片 ---------------- */
  function spot(el) {
    el.addEventListener('pointermove', function (e) {
      const r = el.getBoundingClientRect();
      el.style.setProperty('--mx', (e.clientX - r.left) + 'px');
      el.style.setProperty('--my', (e.clientY - r.top) + 'px');
    });
  }
  function ensureComposerOpen() {
    const composer = document.querySelector('.composer');
    if (composer && composer.classList.contains('collapsed')) {
      const handle = q('#composer-handle');
      if (handle) handle.click();
    }
  }
  function focusComposer() {
    ensureComposerOpen();
    const input = q('#input');
    if (input) input.focus();
  }
  function fillTemplate(tpl, anchor) {
    const input = q('#input');
    if (!input) return;
    const existing = String(input.value || '').trim();
    function apply(mode) {
      ensureComposerOpen();
      const m = /\{\{(.+?)\}\}/.exec(tpl);
      const append = mode === 'append' && existing;
      const prefix = append ? existing + '\n\n' : '';
      if (m) {
        const head = tpl.slice(0, m.index);
        const word = m[1];
        input.value = prefix + head + word + tpl.slice(m.index + m[0].length);
        input.focus();
        const start = prefix.length + head.length;
        try { input.setSelectionRange(start, start + word.length); } catch (e) { /* 不支持选中 */ }
        input.dataset.nhSlot = word;
        input.dataset.nhEmpty = prefix + tpl.replace(m[0], '');
        toast(append
          ? '已追加，替换「' + word + '」后回车发送'
          : '已填入，替换「' + word + '」后回车发送');
      } else {
        input.value = prefix + tpl;
        delete input.dataset.nhSlot;
        delete input.dataset.nhEmpty;
        input.focus();
        try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* 忽略 */ }
        toast(append ? '已追加到输入框' : '已填入，回车发送');
      }
      if (typeof autoGrow === 'function') autoGrow();
      if (typeof cmpUpdateClear === 'function') cmpUpdateClear();
    }
    if (!existing) { apply('replace'); return; }
    openMenu(anchor || input, [{ label: '替换当前草稿', hint: '清空输入框里的现有内容', run: function () { apply('replace'); } },
      { label: '追加到草稿末尾', hint: '保留现有内容', run: function () { apply('append'); } },
      { label: '取消', hint: '', run: function () { /* 保持原样 */ } },
    ]);
  }
  function startReview(card) {
    ensureProject(card, function () {
      const path = projectPath();
      openMenu(card, [{
          label: '未提交改动', hint: '当前工作区相对 HEAD 的差异', run: function () {
            fillTemplate('审查项目 ' + path + ' 的未提交改动：按风险排序，指出具体文件和可落地的改法。'
              + '重点看潜在 bug、边界条件与安全风险。', card);
          },
        }, {
          label: '最近一次提交', hint: 'HEAD 这一提交的改动', run: function () {
            fillTemplate('审查项目 ' + path + ' 最近一次提交（HEAD）的改动：按风险排序，'
              + '指出具体文件和可落地的改法。', card);
          },
        }, {
          label: '指定文件…', hint: '填入文件路径后再发送', run: function () {
            fillTemplate('审查项目 ' + path + ' 中这些文件的改动：{{文件路径}}。'
              + '按风险排序，指出具体文件和可落地的改法。', card);
          },
        }, ]);
    });
  }
  /* 项目型卡片：没有项目时先让用户选一个（最近项目 / 浏览目录）；
     已有项目但 Agent 关着时，先开启再继续。 */
  function ensureProject(anchor, ready) {
    if (projectPath()) {
      if (agentEnabled()) { ready(); return; }
      applyProject(projectPath()).then(function () {
        toast('已为当前项目开启 Agent');
        ready();
      }).catch(function (e) { toast('开启 Agent 失败：' + (e && e.message ? e.message : e), 'error'); });
      return;
    }
    const groups = projectGroups().slice(0, 4);
    const items = groups.map(function (g) {
      return {
        label: g.name || basename(g.path), hint: g.path, run: function () {
          useProject(g.path, false).then(function (ok) { if (ok) ready(); });
        },
      };
    });
    items.push({
      label: '浏览目录…', hint: '还没有项目记录时从这里选', run: function () { pickProjectThen(function () { ready(); }); },
    });
    items.push({ label: '取消', hint: '', run: function () { /* 什么都不做 */ } });
    openMenu(anchor, items);
  }
  /* ---------------- 底部快捷键 ---------------- */
  function bindFoot(root) {
    const mac = isMac();
    qa('.nh-mod', root).forEach(function (k) { k.textContent = mac ? '⌘' : 'Ctrl'; });
    qa('[data-nh-key]', root).forEach(function (btn) {
      btn.addEventListener('click', function () {
        const kind = btn.dataset.nhKey;
        if (kind === 'palette') {
          if (window.uiPalette && typeof window.uiPalette.open === 'function') window.uiPalette.open();
          else {
            const b = q('#btn-palette');
            if (b) b.click();
          }
          return;
        }
        if (kind === 'polish') {
          const input = q('#input');
          if (input && input.value.trim() && typeof improveInput === 'function') {
            improveInput('polish');
          } else {
            if (input) input.focus();
            toast('先输入要润色的内容');
          }
          return;
        }
        if (kind === 'slash') {
          focusComposer();
          const input = q('#input');
          if (input && !input.value.trim()) {
            input.value = '/';
            try { input.setSelectionRange(1, 1); } catch (e) { /* 忽略 */ }
            if (typeof autoGrow === 'function') autoGrow();
            if (typeof cmpUpdateHint === 'function') cmpUpdateHint();
            if (typeof cmpUpdateClear === 'function') cmpUpdateClear();
            if (typeof cmpDetect === 'function') cmpDetect();
          } else if (input && input.value.startsWith('/')) {
            if (typeof cmpDetect === 'function') cmpDetect();
          } else {
            toast(input && input.value.trim()
              ? '指令写在输入框开头，例如 /polish 你的内容'
              : '输入 / 打开指令菜单');
          }
          return;
        }
        if (kind === 'hash') {
          focusComposer();
          toast('输入 # 引用记忆、文件或文档');
        }
      });
    });
  }
  /* ---------------- 分段切换 ---------------- */
  function setIndicator(root, btn) {
    const wrap = q('.nh-switch', root);
    const ind = q('.nh-switch-ind', root);
    if (!wrap || !ind || !btn) return;
    const wr = wrap.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    ind.style.width = br.width + 'px';
    ind.style.height = br.height + 'px';
    ind.style.transform = 'translate(' + (br.left - wr.left) + 'px,' + (br.top - wr.top) + 'px)';
  }
  function panelOn(root, name) {
    const p = q('#nh-panel-' + name, root);
    return !!(p && p.classList.contains('is-on'));
  }
  function activate(root, name) {
    const wrap = q('.nh-panels', root);
    const target = q('#nh-panel-' + name, root);
    if (!wrap || !target) return;
    const current = q('.nh-panel.is-on', root);
    if (current === target) {
      if (name === 'recent') { NH.recentSig = ''; renderResume(root); renderRecent(root, true); }
      if (name === 'project') { NH.projectSig = ''; renderProjects(root, true); }
      return;
    }
    // 先把容器高度锁在当前值，切完再过渡到新面板高度，避免整块跳变
    const h0 = wrap.getBoundingClientRect().height;
    wrap.style.height = h0 + 'px';
    qa('.nh-panel', root).forEach(function (p) {
      const on = p === target;
      p.classList.toggle('is-on', on);
      p.hidden = !on;
    });
    const h1 = target.getBoundingClientRect().height;
    void wrap.offsetHeight;
    wrap.style.height = h1 + 'px';
    clearTimeout(NH.hTimer);
    NH.hTimer = setTimeout(function () { wrap.style.height = ''; }, 380);
    target.classList.remove('nh-enter');
    void target.offsetWidth;
    target.classList.add('nh-enter');
    qa('.nh-switch-btn', root).forEach(function (t) {
      const on = t.dataset.tab === name;
      t.classList.toggle('is-on', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.tabIndex = on ? 0 : -1;
    });
    setIndicator(root, q('.nh-switch-btn.is-on', root));
    if (name === 'recent') { NH.recentSig = ''; renderResume(root); renderRecent(root, true); }
    if (name === 'project') { NH.projectSig = ''; renderProjects(root, true); }
  }
  function bind(root) {
    if (!root || root._nhBound) return;
    root._nhBound = true;
    NH.root = root;
    NH.recentSig = '';
    NH.projectSig = '';
    closeMenu();
    const greet = q('#nh-greet', root);
    if (greet) greet.textContent = greeting();
    // 窗口常开时跨过时段边界也能自动更新（每分钟一次，开销可忽略）
    if (!NH.greetTimer) {
      NH.greetTimer = setInterval(function () {
        const g = q('#nh-greet', NH.root);
        const t = greeting();
        if (g && g.textContent !== t) g.textContent = t;
      }, 60000);
    }
    renderMeta(root);
    renderState(root);
    renderResume(root);
    if (panelOn(root, 'recent')) renderRecent(root, true);
    if (panelOn(root, 'project')) renderProjects(root, true);
    if (window.gmOnboarding && typeof window.gmOnboarding.sync === 'function') window.gmOnboarding.sync();
    // 分段切换
    const tabs = qa('.nh-switch-btn', root);
    tabs.forEach(function (btn, i) {
      btn.addEventListener('click', function () { activate(root, btn.dataset.tab); });
      btn.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
        if (!next) return;
        activate(root, next.dataset.tab);
        next.focus();
      });
    });
    // 灵感卡片：一律只填入草稿；审代码先补齐项目与 Agent，再选范围
    qa('.nh-card', root).forEach(function (card) {
      spot(card);
      card.addEventListener('click', function () {
        if (card.dataset.action === 'review') { startReview(card); return; }
        const tpl = card.dataset.prompt || '';
        if (tpl) fillTemplate(tpl, card);
      });
    });
    bindFoot(root);
    const pick = q('#nh-project-pick', root);
    if (pick) pick.addEventListener('click', function () { pickProjectThen(); });
    const resume = q('#nh-resume', root);
    if (resume) {
      resume.addEventListener('click', function () {
        if (NH.resumeId && typeof selectSession === 'function') selectSession(NH.resumeId);
      });
    }
    const more = q('#nh-recent-more', root);
    if (more) {
      more.addEventListener('click', function () {
        NH.recentAll = !NH.recentAll;
        renderRecent(root, true);
      });
    }
    // 首次指示器位置（等布局稳定）
    requestAnimationFrame(function () {
      setIndicator(root, q('.nh-switch-btn.is-on', root));
    });
  }
  window.gmHomeBind = bind;
  /* 会话 / 配置变化时刷新首屏（只重建可见面板，签名未变时跳过）。 */
  window.gmHomeRefresh = function () {
    const root = NH.root;
    if (!root || !root.isConnected) return;
    renderMeta(root);
    renderState(root);
    renderResume(root);
    if (panelOn(root, 'recent')) renderRecent(root);
    if (panelOn(root, 'project')) renderProjects(root);
    if (window.gmOnboarding && typeof window.gmOnboarding.sync === 'function') window.gmOnboarding.sync();
  };
  /* send.js 发送前调用：占位没替换 / 被删空时阻止发送。 */
  window.nhCheckTemplate = function (text) {
    const input = q('#input');
    if (!input) return true;
    const slot = input.dataset.nhSlot || '';
    const empty = input.dataset.nhEmpty || '';
    if (!slot) return true;
    const norm = function (s) { return String(s || '').replace(/\s+/g, ' ').trim(); };
    if (String(text || '').indexOf(slot) >= 0) {
      toast('先把「' + slot + '」换成具体内容再发送', 'error');
      const i = String(input.value || '').indexOf(slot);
      if (i >= 0) {
        input.focus();
        try { input.setSelectionRange(i, i + slot.length); } catch (e) { /* 忽略 */ }
      }
      return false;
    }
    if (empty && norm(text) === norm(empty)) {
      toast('主题还是空的：先把「' + slot + '」补上', 'error');
      input.focus();
      return false;
    }
    delete input.dataset.nhSlot;
    delete input.dataset.nhEmpty;
    return true;
  };
  window.addEventListener('resize', function () {
    const root = NH.root;
    if (!root || !root.isConnected) return;
    const wrap = q('.nh-panels', root);
    if (wrap) wrap.style.height = '';
    setIndicator(root, q('.nh-switch-btn.is-on', root));
  });
  // 回到窗口 / 标签页时补一次：设置里改了模型、别的窗口新建会话都能反映到首屏
  function quietRefresh() {
    if (typeof window.gmHomeRefresh === 'function') window.gmHomeRefresh();
  }
  window.addEventListener('focus', quietRefresh);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) quietRefresh();
  });
})();
