/* Tab 补全交互演示：灰色后缀预览 / Tab 循环 / 参数分色 / 列表跟随选中滚动 */
(function () {
  'use strict';

  var COMMANDS = [
    { cmd: '/polish', desc: '轻改输入：补指代与产出，保留原话' },
    { cmd: '/deep', desc: '深度具体化：/deep [trae] 内容（trae 为激进扩写）' },
    { cmd: '/translate', desc: 'AI 翻译：/translate [目标语言] 文本' },
    { cmd: '/skill', desc: '调用 Skill：/skill <skill-id 或名称> [补充说明]' },
    { cmd: '/clear', desc: '清空当前会话对话（需确认）' },
    { cmd: '/new', desc: '新建空白会话' },
    { cmd: '/compact', desc: '压缩较早的历史对话' },
    { cmd: '/continue', desc: '像普通消息一样发送「Continue」' },
    { cmd: '/kb', desc: '打开知识库 / 记忆图谱' },
    { cmd: '/settings', desc: '打开设置' },
    { cmd: '/theme', desc: '切换浅色 / 深色主题' }
  ];

  var SKILLS = [
    { id: 'asset-pipeline', name: '素材流水线', desc: '素材扫描 / 图片转换 / 图集打包' },
    { id: 'code-review', name: '代码审查', desc: '审查 diff / 文件 / PR' },
    { id: 'coding-discipline', name: '编码四律', desc: '减少假设、过度设计与范围蔓延' },
    { id: 'commit-pr', name: '提交与变更说明', desc: '写提交信息、PR 与变更日志' },
    { id: 'de-ai-flavor', name: '去AI味', desc: '按具体场景与口吻重写文字' },
    { id: 'debug-helper', name: '调试助手', desc: '可复现报错、崩溃与行为异常' },
    { id: 'decision-compare', name: '决策对比', desc: '多个方案之间做取舍' },
    { id: 'doc-digest', name: '长文提炼', desc: '长文 / 文档 / 会议记录总结' },
    { id: 'html-report', name: 'html-report', desc: '制作 HTML 报告、仪表盘与可视化页面' },
    { id: 'in-your-own-words', name: '用自己的话复述', desc: '复述目标与真正要解决的问题' },
    { id: 'note-for-learning', name: '知识点笔记', desc: '把概念 / 定理 / 公式整理成笔记' },
    { id: 'read-before-write', name: '先读后改', desc: '修改代码或文件前先读目标与调用点' },
    { id: 'reframe', name: '术语重构', desc: '为问题找到准确的专业术语' },
    { id: 'security-review', name: '安全审查', desc: '注入 / 越权 / 密钥泄露 / 依赖风险' },
    { id: 'study-coach', name: '学习教练', desc: '讲题、讲解概念与复习策略' },
    { id: 'translate', name: '翻译与本地化', desc: '中英互译与界面文案翻译' }
  ];
  var ARG_COLORS = ['arg-0', 'arg-1', 'arg-2', 'arg-3', 'arg-4'];

  var input = document.getElementById('demo-input');
  var mirror = document.getElementById('demo-mirror');
  var pop = document.getElementById('demo-pop');
  var usage = document.getElementById('demo-usage');
  var status = document.getElementById('demo-status');
  if (!input || !mirror || !pop) return;

  var view = { kind: null, items: [], selected: 0, ghost: '', tokenStart: 0, tokenEnd: 0 };
  var cycle = null;         // Tab 补全后的循环状态：{ start, end, items, index }
  var selRange = null;      // 蓝色高亮的补全片段 [start, end)
  var dismissed = false;    // Esc 是否临时关闭
  var listSig = '';
  var lastSent = '';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function findSkill(q) {
    var low = String(q || '').toLowerCase();
    if (!low) return SKILLS.slice();
    return SKILLS.filter(function (s) {
      return s.id.toLowerCase().indexOf(low) === 0 || s.name.toLowerCase().indexOf(low) === 0;
    });
  }
  function findSkillExact(token) {
    var low = String(token || '').trim().toLowerCase();
    if (!low) return null;
    for (var i = 0; i < SKILLS.length; i += 1) {
      if (SKILLS[i].id.toLowerCase() === low || SKILLS[i].name.toLowerCase() === low) return SKILLS[i];
    }
    return null;
  }
  function analyze(v) {
    var out = { kind: null, items: [], selected: 0, ghost: '', tokenStart: 0, tokenEnd: 0 };
    if (!v || v.charAt(0) !== '/') return out;
    var skillMatch = /^(\/skill)[ \t]+([\s\S]*)$/.exec(v);
    if (skillMatch) {
      var arg = skillMatch[2];
      if (/\s/.test(arg)) return out;                 // 已进入补充说明，不再弹 Skill 列表
      var q = arg;
      var list = findSkill(q);
      out.kind = 'skill';
      out.items = list;
      out.tokenStart = v.length - arg.length;
      out.tokenEnd = v.length;
      return out;
    }
    if (v.indexOf(' ') >= 0) return out;               // 其它指令带参数：由指令自身处理
    var query = v.slice(1).toLowerCase();
    var cmds = COMMANDS.filter(function (c) { return c.cmd.slice(1).toLowerCase().indexOf(query) === 0; });
    if (!cmds.length) return out;
    out.kind = 'command';
    out.items = cmds;
    out.tokenStart = 0;
    out.tokenEnd = v.length;
    return out;
  }
  function computeGhost() {
    view.ghost = '';
    if (cycle || dismissed) return;
    var item = view.items[view.selected];
    if (!item) return;
    if (view.kind === 'command') {
      if (item.cmd.toLowerCase().indexOf(input.value.toLowerCase()) === 0) {
        view.ghost = item.cmd.slice(input.value.length);
      }
      return;
    }
    var q = input.value.slice(view.tokenStart, view.tokenEnd);
    if (!q) { view.ghost = item.id; return; }
    if (item.id.toLowerCase().indexOf(q.toLowerCase()) === 0) view.ghost = item.id.slice(q.length);
    else if (item.name.toLowerCase().indexOf(q.toLowerCase()) === 0) view.ghost = item.name.slice(q.length);
  }
  function tokenize(v) {
    var out = [];
    var re = /\S+/g;
    var m;
    while ((m = re.exec(v))) out.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
    return out;
  }
  function tokenClass(tok, idx, all) {
    if (!input.value || input.value.charAt(0) !== '/') return 'tok-text';
    if (idx === 0) {
      var low = tok.toLowerCase();
      var exactCmd = COMMANDS.some(function (c) { return c.cmd === low; });
      var prefixCmd = COMMANDS.some(function (c) { return c.cmd.indexOf(low) === 0; });
      return (exactCmd || prefixCmd) ? 'tok-lit' : 'tok-err';
    }
    if (all[0] && all[0].text.toLowerCase() === '/skill' && idx === 1) {
      if (findSkillExact(tok)) return ARG_COLORS[0];
      var prefixSkill = findSkill(tok).length > 0;
      return prefixSkill ? ARG_COLORS[0] : 'tok-err';
    }
    return ARG_COLORS[(idx - 1) % ARG_COLORS.length];
  }
  function renderMirror() {
    var v = input.value;
    var html = '';
    function pushSeg(start, end, cls) {
      if (end <= start) return;
      if (selRange && selRange.start < end && selRange.end > start) {
        var a = Math.max(start, selRange.start);
        var b = Math.min(end, selRange.end);
        if (start < a) html += '<span class="' + cls + '">' + esc(v.slice(start, a)) + '</span>';
        html += '<span class="' + cls + ' sel">' + esc(v.slice(a, b)) + '</span>';
        if (b < end) html += '<span class="' + cls + '">' + esc(v.slice(b, end)) + '</span>';
      } else {
        html += '<span class="' + cls + '">' + esc(v.slice(start, end)) + '</span>';
      }
    }
    if (!v) {
      html = '<span class="tok-text"> </span>';
    } else {
      var toks = tokenize(v);
      var cur = 0;
      for (var i = 0; i < toks.length; i += 1) {
        var t = toks[i];
        if (t.start > cur) pushSeg(cur, t.start, 'tok-space');
        pushSeg(t.start, t.end, tokenClass(t.text, i, toks));
        cur = t.end;
      }
      if (cur < v.length) pushSeg(cur, v.length, 'tok-space');
    }
    if (view.ghost && !cycle && !dismissed) html += '<span class="ghost">' + esc(view.ghost) + '</span>';
    mirror.innerHTML = html;
    input.style.height = 'auto';
    input.style.height = Math.max(46, input.scrollHeight) + 'px';
  }
  function renderList() {
    if (!view.kind || !view.items.length || dismissed) {
      pop.classList.add('hidden');
      pop.innerHTML = '';
      listSig = '';
      return;
    }
    var sig = view.kind + '|' + view.items.map(function (it) { return it.id || it.cmd; }).join(',');
    if (sig !== listSig) {
      listSig = sig;
      pop.scrollTop = 0;
      var rows = view.items.map(function (it, i) {
        var main = view.kind === 'skill' ? it.id : it.cmd;
        var hint = view.kind === 'skill' ? (it.name + ' · ' + it.desc) : it.desc;
        return '<div class="cmp-item" role="option" id="demo-opt-' + i + '" data-i="' + i + '" aria-selected="false">' +
          '<span class="cmp-main">' + esc(main) + '</span>' +
          '<span class="cmp-hint">' + esc(hint) + '</span></div>';
      }).join('');
      pop.innerHTML = '<div class="cmp-group">' + (view.kind === 'skill' ? 'Skill · 输入 id 或名称筛选' : '指令 · Tab 补全') + '</div>' + rows;
      pop.querySelectorAll('.cmp-item').forEach(function (el) {
        el.addEventListener('mousedown', function (e) {
          e.preventDefault();
          view.selected = Number(el.dataset.i);
          acceptSelected(false);
          input.focus();
        });
      });
    }
    pop.classList.remove('hidden');
    paintPopupSelection();
  }
  function paintPopupSelection() {
    if (!view.items.length || dismissed) return;
    var active = null;
    pop.querySelectorAll('.cmp-item').forEach(function (el) {
      var on = Number(el.dataset.i) === view.selected;
      el.classList.toggle('on', on);
      el.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) active = el;
    });
    input.setAttribute('aria-activedescendant', active ? ('demo-opt-' + view.selected) : '');
    if (active) {
      var er = active.getBoundingClientRect();
      var pr = pop.getBoundingClientRect();
      if (er.top < pr.top) pop.scrollTop -= (pr.top - er.top);
      else if (er.bottom > pr.bottom) pop.scrollTop += (er.bottom - pr.bottom);
    }
    renderStatus();
  }
  function renderStatus() {
    if (!status) return;
    var selText = view.items[view.selected] ? (view.items[view.selected].id || view.items[view.selected].cmd) : '—';
    var ghostText = view.ghost ? JSON.stringify(view.ghost) : '（无）';
    var sel = selRange ? (selRange.start + '–' + selRange.end + ' 蓝色选中') : '无';
    var scrollInfo = view.items.length && !dismissed ? (Math.round(pop.scrollTop) + ' / ' + (pop.scrollHeight - pop.clientHeight) + 'px') : '—';
    status.innerHTML =
      '<span>列表：<b>' + (dismissed ? '已关闭' : (view.items.length ? view.items.length + ' 项' : '无')) + '</b></span>' +
      '<span>选中：<b>' + esc(selText) + '</b></span>' +
      '<span>灰色后缀：<code>' + esc(ghostText) + '</code></span>' +
      '<span>补全片段：<b>' + esc(sel) + '</b></span>' +
      '<span>列表滚动：<code>' + esc(scrollInfo) + '</code></span>';
  }
  function renderUsage() {
    if (!usage) return;
    var v = input.value;
    if (!v) { usage.innerHTML = '<span class="u-dim">输入 / 查看指令，或直接输入 /skill &lt;名称&gt; [补充说明]</span>'; return; }
    if (v.charAt(0) !== '/') { usage.innerHTML = '<span class="u-dim">普通文本（不以 / 开头，不启用补全）</span>'; return; }
    var firstSpace = v.indexOf(' ');
    var cmdToken = firstSpace < 0 ? v : v.slice(0, firstSpace);
    var cmd = COMMANDS.filter(function (c) { return c.cmd.toLowerCase() === cmdToken.toLowerCase(); })[0];
    if (!cmd) {
      var prefix = COMMANDS.some(function (c) { return c.cmd.indexOf(cmdToken.toLowerCase()) === 0; });
      if (prefix) {
        usage.innerHTML = '<span class="u-dim">Tab 补全指令：</span><span class="tok-lit">' + esc(cmdToken) + '</span>' +
          '<span class="u-dim">' + esc(view.ghost || '') + '</span>';
      } else {
        usage.innerHTML = '<span class="u-err">未知指令：' + esc(cmdToken) + '</span><span class="u-dim">输入 / 查看 11 条指令</span>';
      }
      return;
    }
    if (cmd.cmd === '/skill') {
      var rest = v.slice(cmdToken.length).trim();
      if (!rest) {
        usage.innerHTML = '<span class="u-dim">语法：</span><span class="tok-lit">/skill</span> ' +
          '<span class="arg-0">&lt;skill-id 或名称&gt;</span> <span class="arg-1">[补充说明]</span>' +
          '<span class="u-dim"> · 共 ' + SKILLS.length + ' 个启用 Skill</span>';
        return;
      }
      var m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
      var token = m ? m[1] : rest;
      var body = m && m[2] ? m[2] : '';
      var hit = findSkillExact(token) || (findSkill(token)[0] || null);
      if (!hit) {
        usage.innerHTML = '<span class="u-err">未知 Skill：' + esc(token) + '</span><span class="u-dim">输入 /skill 查看可用 Skill</span>';
        return;
      }
      var exactHit = findSkillExact(token);
      usage.innerHTML = '<span class="u-dim">将调用 Skill：</span><b class="arg-0">' + esc(hit.id) + '</b>' +
        '<span class="u-dim">（' + esc(hit.name) + '）</span>' +
        (exactHit ? '' : '<span class="u-dim"> · Tab 可补全</span>') +
        (body ? '<span class="u-dim"> · 补充说明：</span><span class="arg-1">' + esc(body) + '</span>' : '<span class="u-dim"> · 补充说明可省略</span>');
      return;
    }
    usage.innerHTML = '<span class="u-dim">按 Enter 执行 </span><b class="tok-lit">' + esc(cmd.cmd) + '</b><span class="u-dim"> · ' + esc(cmd.desc) + '</span>';
  }
  function refresh() {
    dismissed = false;
    cycle = null;
    selRange = null;
    view = analyze(input.value);
    if (!view.items.length) view.selected = 0;
    computeGhost();
    renderMirror();
    renderList();
    renderUsage();
    renderStatus();
  }
  function applyCycleValue() {
    var item = cycle.items[cycle.index];
    input.value = input.value.slice(0, cycle.start) + item.id + input.value.slice(cycle.end);
    cycle.end = cycle.start + item.id.length;
    selRange = { start: cycle.start, end: cycle.end };
    view.kind = 'skill';
    view.items = cycle.items;
    view.selected = cycle.index;
    view.tokenStart = cycle.start;
    view.tokenEnd = cycle.end;
    view.ghost = '';
    try { input.setSelectionRange(cycle.start, cycle.end); } catch (e) { /* 忽略 */ }
    renderMirror();
    renderList();
    paintPopupSelection();
    renderUsage();
    renderStatus();
  }
  function acceptSelected(appendSpace) {
    if (!view.items.length || dismissed) return;
    var item = view.items[view.selected];
    if (view.kind === 'command') {
      input.value = item.cmd + (appendSpace !== false ? ' ' : '');
      var end = input.value.length;
      try { input.setSelectionRange(end, end); } catch (e) { /* 忽略 */ }
      refresh();
      return;
    }
    var start = view.tokenStart;
    var finish = view.tokenEnd;
    input.value = input.value.slice(0, start) + item.id + input.value.slice(finish);
    var newEnd = start + item.id.length;
    cycle = { start: start, end: newEnd, items: view.items.slice(), index: view.selected };
    selRange = { start: start, end: newEnd };
    view.kind = 'skill';
    view.items = cycle.items;
    view.selected = cycle.index;
    view.tokenStart = start;
    view.tokenEnd = newEnd;
    view.ghost = '';
    try { input.setSelectionRange(start, newEnd); } catch (e) { /* 忽略 */ }
    renderMirror();
    renderList();
    paintPopupSelection();
    renderUsage();
    renderStatus();
  }
  function moveSel(dir) {
    if (!view.items.length || dismissed) return;
    var n = view.items.length;
    view.selected = (view.selected + dir + n) % n;
    if (cycle) {
      cycle.index = view.selected;
      applyCycleValue();
      return;
    }
    computeGhost();
    renderMirror();
    paintPopupSelection();
    renderUsage();
  }
  function collapseCycle() {
    if (!cycle) return;
    var end = cycle.end;
    cycle = null;
    selRange = null;
    try { input.setSelectionRange(end, end); } catch (e) { /* 忽略 */ }
    view = analyze(input.value);
    computeGhost();
    renderMirror();
    renderList();
    renderUsage();
  }
  function simulateSend() {
    if (!input.value.trim()) return;
    lastSent = input.value;
    dismissed = true;
    cycle = null;
    selRange = null;
    renderMirror();
    renderList();
    renderUsage();
    if (usage) {
      usage.innerHTML += ' <span class="u-sent">· 已模拟发送</span>';
    }
    renderStatus();
    input.blur();
    setTimeout(function () { input.focus(); }, 350);
  }

  input.addEventListener('input', function () {
    refresh();
  });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey) {
      if (view.items.length && !dismissed) {
        e.preventDefault();
        if (cycle) {
          var n = cycle.items.length;
          cycle.index = (cycle.index + (e.shiftKey ? -1 : 1) + n) % n;
          applyCycleValue();
        } else {
          if (e.shiftKey && view.items.length) view.selected = view.items.length - 1;
          acceptSelected(true);
        }
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (view.items.length && !dismissed) {
        e.preventDefault();
        moveSel(e.key === 'ArrowDown' ? 1 : -1);
      }
      return;
    }
    if (e.key === 'Escape') {
      if (view.items.length && !dismissed) {
        e.preventDefault();
        dismissed = true;
        cycle = null;
        selRange = null;
        renderMirror();
        renderList();
        renderUsage();
        renderStatus();
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      simulateSend();
      return;
    }
    if (cycle && !e.shiftKey) collapseCycle();
  });
  window.addEventListener('resize', function () {
    renderMirror();
  });

  // 预设示例
  document.querySelectorAll('[data-preset]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      input.value = btn.getAttribute('data-preset');
      dismissed = false;
      try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* 忽略 */ }
      refresh();
      input.focus();
    });
  });

  // 初始示例
  input.value = '/sk';
  refresh();
})();
