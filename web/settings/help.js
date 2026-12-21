'use strict';
/* 设置弹窗 · help.js
   帮助页：目录 / 筛选 / 去设置
   原 web/settings.js 拆分而来：按 index.html 中的顺序加载，共享全局作用域。 */
/* ============================================================
   帮助页：目录 / 筛选 / 展开收起 / 去设置
   ============================================================ */
// 条目标题 → [设置分页, 定位关键词]。没有对应设置页的条目不列（不给假的入口）。
const HELP_SET_TARGET = {
  '第一次打开：先做这三件事': ['chat', '密钥'],
  '新手推荐：这些开关怎么放': ['chat', '密钥'],
  '出错了怎么办': ['data', '运行 状态'],
  '填写接口、密钥和模型': ['chat', '密钥'],
  '轻量模型是干什么的': ['chat', '轻量'],
  '本地混合模式：省钱还是纯 API': ['chat', '混合'],
  '断流重试：卡住会不会重发': ['chat', '重试'],
  '余额和用量怎么看': ['chat', '余额'],
  '图像识别（图片 / 截图）': ['chat', '视觉'],
  '深度思考：开不开、选哪档': ['chat', '思考'],
  '上下文圆环：快满了怎么办': ['context', '压缩'],
  '省费模式：到底省了什么': ['context', '省费'],
  '记忆、知识库和用户画像有什么区别': ['context', '记忆'],
  '让 AI 记住你的偏好（用户规则 / 学习指令）': ['profile', '画像'],
  '联网搜索：什么时候用': ['search', '搜索'],
  '搜索服务商怎么选': ['search', '服务商'],
  '检索行为与信息量上限': ['search', '条数'],
  'Agent 沙箱：四种状态能做什么': ['agent', '审批'],
  '沙箱能改什么、不能改什么': ['agent', '写前读'],
  '沙箱能读什么、用哪些工具读': ['agent', '工具'],
  '审批四档怎么选': ['agent', '审批'],
  '自定义规则：用 .gm/agent-rules.json 精确控制': ['agent', '全局'],
  '命令能跑什么、不能跑什么': ['agent', '命令'],
  '改完的文件：审阅、保留、撤销': ['flow', '撤销'],
  '自动续跑、执行计划与验收': ['appearance', '自动续跑'],
  '提问卡与自主决策': ['agent', '提问'],
  '执行上限、并发与工具结果预算': ['agent', '轮次'],
  '子代理团队与自动派发': ['agents', '子代理'],
  '并行探索（explore）与嵌套后台': ['flow', '并行'],
  '并行写隔离与 worktree': ['agents', '并行写隔离'],
  '脚本编排（Code Mode / run_script）': ['agents', '脚本编排'],
  'Agent 多阶段工作流': ['flow', '工作流'],
  '研究闸门（复刻 / 还原类任务）': ['flow', '研究'],
  'Computer Use：操作内置浏览器与桌面': ['ext', '浏览器'],
  '编辑器 AI Tab 补全': ['ext', 'Tab'],
  '代码工具：pyright 与 Git 提交': ['ext', 'Git'],
  '外部工具（MCP）': ['ext', 'MCP'],
  '生命周期钩子（Hooks）': ['ext', 'Hooks'],
  'Skill 技能包': ['skills', 'Skill'],
  '外观：主题、字号、护眼与动效': ['appearance', '主题'],
  '对话过程显示：折叠、时间轴与证据区': ['appearance', '过程'],
  '语音输入': ['speech', '语音'],
  '提醒与通知': ['remind', '提醒'],
  '快捷键': ['keys', '快捷键'],
  '手机访问': ['mobile', '手机'],
  '数据、备份与恢复': ['data', '备份'],
  '系统维护：存储、日志与索引': ['data', '存储'],
  '使用统计：你每天用在哪': ['activity', '统计'],
  '运行观测：看每轮重试与 token': ['observe', '回合'],
};
let helpGroups = [];
let helpOpenSnap = null;      // 筛选前的展开状态，清空筛选时还原
let helpSpyBound = false;
function helpPaneEl() {
  return settingsPaneEl('help');
}
function initHelpPane() {
  const pane = helpPaneEl();
  const head = pane && pane.querySelector('#help-head');
  if (!pane || !head || pane.dataset.helpReady === '1') return;
  pane.dataset.helpReady = '1';
  // 按文档顺序切组：h4 开头，后面到下一个 h4 之间的 details 属于该组
  const nodes = Array.from(pane.querySelectorAll('h4.set-group, details.help-sec'));
  helpGroups = [];
  let cur = null;
  nodes.forEach((el, i) => {
    if (el.tagName === 'H4') {
      cur = { h4: el, title: el.textContent.trim(), secs: [] };
      helpGroups.push(cur);
    } else if (cur) {
      cur.secs.push(el);
      if (!el.id) el.id = 'help-' + (i + 1);    // 稳定锚点，便于深链
    }
  });
  head.innerHTML =
    '<div class="help-toolbar"><input id="help-filter" class="help-filter" type="search" placeholder="筛选本页说明（如 压缩 / 通知 / 计划）" aria-label="筛选帮助说明">' +
    '<button class="help-act" type="button" data-act="toggle">全部展开</button></div><div class="help-toc-row"><div class="help-toc" id="help-toc"></div>' +
    '<span class="help-count" id="help-count"></span></div>';
  const toc = head.querySelector('#help-toc');
  toc.innerHTML = helpGroups.map((g, i) =>
    '<button type="button" data-g="' + i + '">' + escapeHtml(g.title) +
    '<span class="help-toc-n">' + g.secs.length + '</span></button>').join('');
  toc.querySelectorAll('button').forEach((b) => {
    const g = helpGroups[Number(b.dataset.g)];
    g.chip = b;
    b.onclick = () => helpJumpGroup(g);
  });
  helpGroups.forEach((g) => {
    const note = document.createElement('span');
    note.className = 'help-group-note';
    note.textContent = g.secs.length + ' 条';
    g.h4.appendChild(note);
    g.secs.forEach((sec) => {
      const sum = sec.querySelector('summary');
      if (!sum) return;
      const title = sum.textContent.trim();
      sum.textContent = '';
      const span = document.createElement('span');
      span.className = 'help-sec-title';
      span.textContent = title;
      span.dataset.text = title;
      sum.appendChild(span);
      const t = HELP_SET_TARGET[title];
      if (t) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'help-set';
        btn.textContent = '去设置';
        btn.title = '跳到「' + settingsPaneName(t[0]) + '」中对应的设置项';
        btn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();     // 别让 summary 顺手把条目收起
          helpGoSetting(t[0], t[1]);
        };
        sum.appendChild(btn);
      }
    });
  });
  const filter = head.querySelector('#help-filter');
  filter.oninput = () => helpApplyFilter(filter.value);
  head.querySelector('[data-act="toggle"]').onclick = () => {
    const btn = head.querySelector('[data-act="toggle"]');
    // 还有没展开的（且没被筛掉）就全开，否则全收
    const anyClosed = helpGroups.some((g) => g.secs.some(
      (s) => !s.open && !s.classList.contains('help-hidden')));
    helpGroups.forEach((g) => g.secs.forEach((s) => {
      s.open = anyClosed && !s.classList.contains('help-hidden');
    }));
    btn.textContent = anyClosed ? '全部收起' : '全部展开';
  };
  helpBindSpy(pane);
  helpCountUpdate();
  helpSyncHeadHeight(pane);
  // 深链：#help-12 / openModal({ tab:'help', anchor:'help-12' })
  const m = /^#(help-\d+)$/.exec(location.hash || '');
  if (m) openHelpAnchor(m[1]);
}
function resetHelpFilter() {
  const f = document.querySelector('#modal #help-filter');
  if (f) f.value = '';
  if (helpGroups.length) helpApplyFilter('');
}
function helpCountUpdate(hit) {
  const el = document.querySelector('#modal #help-count');
  if (!el) return;
  const total = helpGroups.reduce((n, g) => n + g.secs.length, 0);
  el.textContent = (hit == null || hit === total) ? ('共 ' + total + ' 条') : ('命中 ' + hit + ' / ' + total);
}
function helpApplyFilter(q) {
  const pane = helpPaneEl();
  if (!pane || !helpGroups.length) return;
  const kws = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (kws.length && !helpOpenSnap) {
    helpOpenSnap = helpGroups.map((g) => g.secs.map((s) => s.open));
  } else if (!kws.length && helpOpenSnap) {
    // 清空筛选：回到筛选前看到的样子
    helpGroups.forEach((g, gi) => g.secs.forEach((s, si) => {
      s.open = !!(helpOpenSnap[gi] && helpOpenSnap[gi][si]);
    }));
    helpOpenSnap = null;
  }
  let shown = 0;
  helpGroups.forEach((g) => {
    let visible = 0;
    g.secs.forEach((sec) => {
      const title = sec.querySelector('.help-sec-title');
      const text = (title && title.dataset.text) || (title ? title.textContent : '');
      // 正文也参与匹配：用户想找「通知」时，正文提到的那条也该命中
      if (sec.dataset.plain == null) sec.dataset.plain = (sec.textContent || '').toLowerCase();
      const hay = ((sec.dataset.search || '') + ' ' + text + ' ' + sec.dataset.plain).toLowerCase();
      const hit = kws.every((k) => hay.includes(k));
      sec.classList.toggle('help-hidden', !hit);
      if (hit) {
        visible += 1;
        if (kws.length) sec.open = true;      // 筛选时直接展开，省一次点击
      }
      if (title) title.innerHTML = kws.length ? markSearchText(text, kws) : escapeHtml(text);
    });
    // 整组没命中就一起藏（h4、它所在的 set-card 与目录 chip）
    const card = g.h4.closest('.set-card');
    g.h4.classList.toggle('help-hidden', !visible);
    if (card) card.classList.toggle('help-hidden', !visible);
    if (g.chip) {
      g.chip.classList.toggle('help-hidden', !visible);
      const n = g.chip.querySelector('.help-toc-n');
      if (n) n.textContent = kws.length ? (visible + '/' + g.secs.length) : String(g.secs.length);
    }
    shown += visible;
  });
  helpCountUpdate(kws.length ? shown : null);
  const box = pane.parentElement;
  if (kws.length && box) box.scrollTop = 0;
}
function helpJumpGroup(g) {
  if (!g) return;
  g.h4.scrollIntoView({ block: 'start', behavior: GM_SMOOTH });
}
function helpGoSetting(tab, kw) {
  const pane = settingsPaneEl(tab);
  if (!pane) return;
  setSettingsTab(settingsPageOfPane(tab));
  let target = null;
  if (kw) {
    const k = String(kw).toLowerCase();
    target = Array.from(pane.querySelectorAll('[data-search]')).find(
      (el) => (el.dataset.search || '').toLowerCase().includes(k));
  }
  requestAnimationFrame(() => {
    if (target) {
      // 目标可能藏在收起的折叠卡里：先展开祖先 details，否则高亮看不见
      let p = target.parentElement;
      while (p && p !== pane) {
        if (p.tagName === 'DETAILS' && !p.open) p.open = true;
        p = p.parentElement;
      }
    }
    (target || pane).scrollIntoView({ block: 'center', behavior: GM_SMOOTH });
    if (!target) return;
    target.classList.add('help-flash');
    setTimeout(() => target.classList.remove('help-flash'), 1200);
  });
}
function helpBindSpy(pane) {
  if (helpSpyBound) return;
  const box = pane.parentElement;
  if (!box) return;
  helpSpyBound = true;
  box.addEventListener('scroll', () => {
    if (!isOpen($('#modal')) || pane.classList.contains('hidden')) return;
    helpUpdateSpy();
  }, { passive: true });
  window.addEventListener('resize', () => helpSyncHeadHeight(pane));
}
/* 「帮助」内部的吸附区贴在滚动区顶部。设置页页头现在已经不吸顶，
   只有页头仍是 sticky 时才需要为它让位（保留兼容，方便以后改回去）。
   高度同时写进 CSS 变量，供目录高亮与 scroll-margin 使用 */
function helpSyncHeadHeight(pane) {
  const head = pane && pane.querySelector('#help-head');
  if (!head) return;
  const box = pane.parentElement;
  const pageHead = box && box.querySelector('.set-page-head');
  let ph = 0;
  if (pageHead && getComputedStyle(pageHead).position === 'sticky') {
    ph = Math.round(pageHead.getBoundingClientRect().height);
  }
  head.style.top = ph + 'px';
  try {
    pane.style.setProperty('--help-head-h',
      (ph + Math.round(head.getBoundingClientRect().height) + 28) + 'px');
  } catch (e) { /* 忽略 */ }
}
function helpUpdateSpy() {
  const pane = helpPaneEl();
  const toc = pane && pane.querySelector('#help-toc');
  if (!pane || !toc || !helpGroups.length || pane.classList.contains('hidden')) return;
  const box = pane.parentElement;
  // 用同步好的「页头 + 吸附区」高度：否则分组标题刚滚到它下方时，高亮还停在上一个组
  const hh = parseFloat(getComputedStyle(pane).getPropertyValue('--help-head-h')) || 120;
  const top = box.getBoundingClientRect().top + hh;
  let idx = 0;
  helpGroups.forEach((g, i) => {
    if (g.h4.classList.contains('help-hidden')) return;
    if (g.h4.getBoundingClientRect().top <= top) idx = i;
  });
  toc.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.g) === idx);
  });
}
function openHelpAnchor(id) {
  const sec = document.getElementById(id);
  if (!sec) return;
  sec.open = true;
  requestAnimationFrame(() => sec.scrollIntoView({ block: 'center', behavior: GM_SMOOTH }));
}
