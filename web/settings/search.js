'use strict';
/* 设置弹窗 · search.js
   设置内搜索 / 键盘操作 / 数值滑块联动
   原 web/settings.js 拆分而来：按 index.html 中的顺序加载，共享全局作用域。 */
/* 范围型数值：滑块 + 数字输入联动 */
function addRangeCompanions() {
  RANGE_FIELDS.forEach(([id, min, max, step]) => {
    const num = document.querySelector('#modal #' + id);
    if (!num) return;
    let wrap = num.closest('.range-row');
    let range = wrap ? wrap.querySelector('input[type="range"]') : null;
    if (!range) {
      wrap = document.createElement('div');
      wrap.className = 'range-row';
      range = document.createElement('input');
      range.type = 'range';
      range.className = 'range';
      range.min = String(min);
      range.max = String(max);
      range.step = String(step);
      num.parentNode.insertBefore(wrap, num);
      wrap.appendChild(range);
      wrap.appendChild(num);
      num.addEventListener('input', () => { range.value = num.value; });
    }
    range.value = num.value;
    range.oninput = () => {
      num.value = range.value;
      num.dispatchEvent(new Event('input', { bubbles: true }));
    };
  });
}
/* 字段级校验（UX-10）：数值范围 / URL 格式 / 模型必填联动，就地给出原因与修正建议；
   保存前汇总全部错误并可点击定位，不再只弹一句 Toast 或静默钳值。 */
const _fieldHints = new WeakMap();
const SETTINGS_URL_IDS = {
  'chat-url': '接口地址', 'vision-url': '接口地址', 'light-url': '轻量接口地址',
  'chat-balance-url': '余额查询地址', 'vision-balance-url': '余额查询地址',
  'search-url': '搜索接口地址', 'search-balance-url': '余额查询地址',
};
/* 取控件对应的标签文案：aria-label → label[for] → .set-row / 前一个 label */
function settingsFieldLabel(input) {
  if (!input) return '';
  const al = input.getAttribute && input.getAttribute('aria-label');
  if (al) return String(al).trim();
  const scope = (input.closest && input.closest('.pane')) || document;
  if (input.id) {
    const l = scope.querySelector('label[for="' + input.id + '"]');
    if (l) return String(l.textContent || '').trim();
  }
  const row = input.closest ? input.closest('.set-row') : null;
  if (row) {
    const lab = row.querySelector('.field-label');
    if (lab) return String(lab.textContent || '').trim();
  }
  let p = input.previousElementSibling;
  for (let i = 0; i < 4 && p; i += 1) {
    if (p.matches && p.matches('label.field-label, label.check-row')) return String(p.textContent || '').trim();
    if (p.tagName === 'LABEL') return String(p.textContent || '').trim();
    p = p.previousElementSibling;
  }
  const ph = input.getAttribute && input.getAttribute('placeholder');
  return ph ? String(ph).trim() : '';
}
function settingsFieldHint(input) {
  let hint = _fieldHints.get(input);
  if (!hint) {
    hint = document.createElement('span');
    hint.className = 'field-err';
    hint.hidden = true;
    hint.setAttribute('role', 'alert');
    if (input.id) hint.id = 'gm-field-err-' + input.id;
    _fieldHints.set(input, hint);
  }
  // 设置页会重排 / 重新包 .set-row、pane 也会 detach/attach：
  // 每次都把提示重新挂到控件当前所在位置，避免旧位置失效（detached 时也不能新建空提示）。
  const rangeRow = input.closest ? input.closest('.range-row') : null;
  if (rangeRow && rangeRow.parentNode) {
    if (hint.parentNode !== rangeRow.parentNode || hint.previousElementSibling !== rangeRow) {
      rangeRow.insertAdjacentElement('afterend', hint);
    }
  } else if (input.parentNode) {
    if (hint.parentNode !== input.parentNode || hint.previousElementSibling !== input) {
      input.parentNode.insertBefore(hint, input.nextSibling);
    }
  }
  return hint;
}
function settingsFieldError(input, msg) {
  const hint = settingsFieldHint(input);
  hint.textContent = msg || '';
  hint.hidden = !msg;
  if (msg) {
    input.setAttribute('aria-invalid', 'true');
    input.classList.add('is-invalid');
    if (hint.id) input.setAttribute('aria-describedby', hint.id);
  } else {
    input.removeAttribute('aria-invalid');
    input.classList.remove('is-invalid');
  }
  return !msg;
}
function settingsUrlOk(raw) {
  if (!raw) return true;
  if (!/^https?:\/\/[^\s]+$/i.test(raw)) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (e) { return false; }
}
function validateSettingsNumber(input) {
  if (!input || !input.matches
      || !input.matches('input[type="number"], input[type="range"]')) return true;
  const min = input.hasAttribute('min') ? Number(input.min) : null;
  const max = input.hasAttribute('max') ? Number(input.max) : null;
  if (min === null && max === null) return settingsFieldError(input, '');
  const raw = String(input.value == null ? '' : input.value).trim();
  let msg = '';
  if (raw !== '') {                       // 留空交给默认值，不算非法输入
    const n = Number(raw);
    const range = (min !== null && max !== null) ? ('（范围 ' + min + '–' + max + '）') : '';
    if (!Number.isFinite(n)) msg = '请输入数字' + range;
    else if (min !== null && n < min) msg = '不能小于 ' + min + range;
    else if (max !== null && n > max) msg = '不能大于 ' + max + range;
  }
  return settingsFieldError(input, msg);
}
function settingsIsUrlOrModel(el) {
  if (!el || !el.id) return false;
  return Object.prototype.hasOwnProperty.call(SETTINGS_URL_IDS, el.id)
    || el.id === 'chat-model' || el.id === 'vision-model';
}
function validateSettingsField(input) {
  if (!input || !input.id) return true;
  if (input.matches && input.matches('input[type="number"], input[type="range"]')) return validateSettingsNumber(input);
  if (Object.prototype.hasOwnProperty.call(SETTINGS_URL_IDS, input.id)) {
    const raw = String(input.value || '').trim();
    if (!settingsUrlOk(raw)) {
      return settingsFieldError(input, '需填写以 http:// 或 https:// 开头的有效地址（例如 https://api.openai.com/v1）');
    }
    return settingsFieldError(input, '');
  }
  if (input.id === 'chat-model' || input.id === 'vision-model') {
    const provider = input.id.slice(0, -6);
    const urlEl = settingsQuery('#' + provider + '-url');
    const rawUrl = urlEl ? String(urlEl.value || '').trim() : '';
    if (rawUrl && !String(input.value || '').trim()) {
      return settingsFieldError(input, '已填接口地址时，模型名不能为空（例如 deepseek-chat / gpt-4o）');
    }
    return settingsFieldError(input, '');
  }
  return true;
}
function settingsValidatableFields() {
  const out = [];
  allSettingsPanes().forEach((pane) => {
    pane.querySelectorAll('input[type="number"], input[type="range"], input[type="text"]').forEach((el) => {
      if (!el.id) return;
      if (el.type === 'number' || el.type === 'range' || settingsIsUrlOrModel(el)) out.push(el);
    });
  });
  return out;
}
function settingsErrorSummaryEl() {
  let box = document.getElementById('settings-error-summary');
  if (box && box.isConnected) return box;
  const content = document.querySelector('#modal .settings-content');
  if (!content) return null;
  box = document.createElement('div');
  box.id = 'settings-error-summary';
  box.className = 'settings-errors hidden';
  box.setAttribute('role', 'alert');
  content.insertBefore(box, content.firstChild);
  return box;
}
function renderSettingsErrorSummary(bad) {
  const box = settingsErrorSummaryEl();
  if (!box) return;
  const list = Array.isArray(bad) ? bad : [];
  if (!list.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  box.innerHTML = '<div class="settings-errors-head"><b>还有 ' + list.length + ' 项设置需要修正</b>'
    + '<button type="button" class="gm-btn gm-ghost gm-sm" data-err-close>收起</button></div>'
    + '<ul class="settings-errors-list">' + list.map((it, i) =>
      '<li><button type="button" class="settings-error-jump" data-i="' + i + '">'
      + escapeHtml(it.label || it.id || '设置项') + '：' + escapeHtml(it.msg || '填写有误')
      + '</button></li>').join('') + '</ul>';
  box.querySelectorAll('.settings-error-jump').forEach((b) => {
    b.onclick = () => {
      const it = list[Number(b.dataset.i)];
      if (!it) return;
      const pane = it.el && it.el.closest ? it.el.closest('.pane') : null;
      const paneName = pane ? pane.dataset.pane : '';
      if (paneName && typeof settingsPageOfPane === 'function' && typeof setSettingsTab === 'function') {
        setSettingsTab(settingsPageOfPane(paneName));
      }
      requestAnimationFrame(() => requestAnimationFrame(() => {
        let target = null;
        try { target = (typeof settingsQuery === 'function') ? settingsQuery('#' + it.id) : null; } catch (e) { target = null; }
        if (!target) target = document.getElementById(it.id);
        if (!target) return;
        const card = target.closest ? target.closest('.set-card') : null;
        if (card && typeof setCardCollapsed === 'function') setCardCollapsed(card, false, true);
        const det = target.closest ? target.closest('details') : null;
        if (det) det.open = true;
        try { target.scrollIntoView({ block: 'center' }); target.focus(); } catch (e) { /* 忽略 */ }
        if (typeof flashSettingsTarget === 'function') flashSettingsTarget(target);
      }));
    };
  });
  const closeBtn = box.querySelector('[data-err-close]');
  if (closeBtn) closeBtn.onclick = () => { box.classList.add('hidden'); };
}
/* 保存前统一检查：全部字段校验 → 汇总错误列表 → 切到第一处并聚焦 */
function validateSettingsInputs(focus) {
  const bad = [];
  settingsValidatableFields().forEach((el) => {
    if (!validateSettingsField(el)) {
      const hint = settingsFieldHint(el);
      bad.push({ el: el, id: el.id, label: settingsFieldLabel(el), msg: hint.textContent || '填写有误' });
    }
  });
  validateSettingsInputs.lastBad = bad;
  renderSettingsErrorSummary(bad);
  if (!bad.length) return true;
  if (focus) {
    const first = bad[0];
    const pane = first.el.closest ? first.el.closest('.pane') : null;
    if (pane && typeof setSettingsTab === 'function') {
      setSettingsTab(settingsPageOfPane(pane.dataset.pane));
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        let target = null;
        try { target = (typeof settingsQuery === 'function') ? settingsQuery('#' + first.id) : null; } catch (e) { target = null; }
        if (!target) target = document.getElementById(first.id) || first.el;
        try { target.scrollIntoView({ block: 'center' }); target.focus(); } catch (e) { /* 忽略 */ }
        if (typeof flashSettingsTarget === 'function') flashSettingsTarget(target);
      });
    });
  }
  return false;
}
(function bindSettingsFieldValidation() {
  const modal = document.querySelector('#modal');
  if (!modal) return;
  const check = (e) => {
    const t = e.target;
    if (!t || !t.id || !t.matches) return;
    if (!t.matches('input[type="number"], input[type="range"], input[type="text"]')) return;
    if (t.type !== 'number' && t.type !== 'range' && !settingsIsUrlOrModel(t)) return;
    validateSettingsField(t);
    const box = document.getElementById('settings-error-summary');
    if (box && !box.classList.contains('hidden')) validateSettingsInputs(false);
  };
  modal.addEventListener('input', check);
  modal.addEventListener('change', check);
})();
/* 页签顺序以 DOM 为准，避免再维护一份数组 */
function settingsTabs() {
  return $$('#modal .settings-nav .snav-btn').map((b) => b.dataset.tab);
}
function settingsLastTab() {
  try {
    const t = settingsNormalizeTab(localStorage.getItem(SETTINGS_LAST_TAB_KEY));
    if (t && document.querySelector('#modal .snav-btn[data-tab="' + t + '"]')) return t;
  } catch (e) { /* 忽略 */ }
  return 'chat';
}
/* 一页 = 一个主题：页面里的 pane 全部展示，不再有二级分段 */
function settingsVisiblePanes(page) {
  return settingsPagePanes(page);
}
function readSettingsScroll() {
  try { return JSON.parse(localStorage.getItem(SETTINGS_SCROLL_KEY) || '{}') || {}; }
  catch (e) { return {}; }
}
function saveSettingsScroll(tab) {
  const content = $('#modal .settings-content');
  if (!content || !tab) return;
  const map = readSettingsScroll();
  map[tab] = content.scrollTop;
  try { localStorage.setItem(SETTINGS_SCROLL_KEY, JSON.stringify(map)); } catch (e) { /* 忽略 */ }
}
function restoreSettingsScroll(tab) {
  const content = $('#modal .settings-content');
  if (!content) return;
  const map = readSettingsScroll();
  content.scrollTop = Number(map[tab] || 0) || 0;
}
function updateSettingsPageHead(name) {
  const meta = SETTINGS_PAGE_META[name] || [name || '', ''];
  const title = $('#settings-page-title');
  const desc = $('#settings-page-desc');
  if (title) title.textContent = meta[0];
  if (desc) desc.textContent = meta[1];
  const reset = $('#settings-page-reset');
  if (reset) reset.classList.toggle('hidden', !pageResetSpec(name));
  if (name === 'data') {
    loadAppInfo();
    if (typeof loadHealth === 'function') loadHealth();
    if (typeof loadSettingsHistory === 'function') loadSettingsHistory();
  }
  if (name === 'activity' && typeof loadActivityStats === 'function') loadActivityStats();
  if (name === 'observe' && typeof loadObservePanel === 'function') loadObservePanel();
  if (name === 'mobile' && typeof loadMobileStatus === 'function') loadMobileStatus();
}
function openModalReal(opts) {
  opts = opts || {};
  const modal = $('#modal');
  if (isOpen(modal)) { if (opts.tab) setSettingsTab(opts.tab); return; }
  // 设置页脚本与样式按需加载（模型 / Agent / 帮助 / 草稿 / 历史等）：首屏不解析这一组。
  // 首次打开先拉组再继续；加载中重复点击共用同一 promise，失败时仍走原有报错路径。
  if ((typeof buildApiPane !== 'function' || typeof buildAgentPane !== 'function')
      && typeof window.gmLoadGroup === 'function') {
    if (!openModalReal._groupTried) {
      openModalReal._groupTried = true;
      openModalReal._groupPromise = window.gmLoadGroup('settings-panes')
        .catch((e) => {
          // 加载失败不阻塞打开静态面板，但必须告知原因并允许重试（UX-08）
          openModalReal._groupTried = false;
          if (typeof toast === 'function') {
            toast('设置面板加载失败：' + ((e && e.message) || e), 'error', {
              action: { label: '重试', run: () => { try { openModalReal(opts); } catch (err) { /* 重试入口自身失败不递归 */ } } },
            });
          }
        });
    }
    if (openModalReal._groupPromise) {
      const wait = openModalReal._groupPromise;
      wait.then(() => {
        if (openModalReal._groupPromise === wait) openModalReal._groupPromise = null;
        openModalReal(opts);
      });
      return;
    }
  }
  // 窄屏：设置是整窗页面，先把侧栏抽屉收起，避免抽屉压在设置上方
  try {
    if (window.matchMedia('(max-width: 900px)').matches) {
      const app = $('#app');
      if (app && !app.classList.contains('side-collapsed')) {
        const sideBtn = $('#btn-sidebar-top');
        if (sideBtn) sideBtn.click();
      }
    }
  } catch (e) { /* 忽略 */ }
  draftCfg = deepCopy(state.config || {});
  draftProfile = deepCopy(state.profile || {});
  settingsDefaults = null;
  settingsCurrentTab = '';
  const panes = buildDynamicPanes();
  fillStaticSettings(draftCfg, draftProfile);
  // 打开设置时自动查一次余额（不阻塞界面）
  refreshBalance('chat', panes[0]);
  refreshBalance('vision', panes[0]);
  if (typeof loadSkills === 'function') loadSkills();    // Skill 列表（静态面板，只刷数据）
  if (typeof loadAgents === 'function') loadAgents();    // 子代理定义（静态面板，只刷数据）
  if (typeof loadTasks === 'function') loadTasks();      // 提醒面板
  if (typeof syncReminderSwitches === 'function') syncReminderSwitches();
  const mobileOpen = window.matchMedia('(max-width: 900px)').matches;
  setSettingsTab(opts.tab || settingsLastTab());
  // 手机端从「设置」入口进来先看分类列表；深链指定页签才直接进详情
  if (mobileOpen && !opts.tab) modal.classList.remove('mobile-page');
  showWithAnim(modal);
  // 先让弹窗出来，再做全量装饰 / 搜索索引 / 快照：这些都要遍历全部设置分页，
  // 同步做会让「点设置」到「看到界面」多等上百毫秒。
  requestAnimationFrame(() => {
    // 打开动画开始后再对齐导航：窄屏导航自身滚动，确保当前分类在可视区内
    const an = $('#modal .settings-nav .snav-btn.active');
    if (an && an.scrollIntoView) {
      try { an.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ }
    }
    decorateSettingsPanes();
    foldLongHints();
    addRangeCompanions();
    bindAnchorsScroll();
    initHelpPane();                    // 依赖 set-card，必须在 decorate 之后
    helpSyncHeadHeight(helpPaneEl());
    resetHelpFilter();
    if (opts.anchor) openHelpAnchor(opts.anchor);
    if (typeof applySettingsMeta === 'function') applySettingsMeta();
    if (typeof updateSettingsDraftBar === 'function') updateSettingsDraftBar();
    buildSettingsSearchIndex();        // 动态面板刚重建，索引必须在这之后重建
    resetSettingsSearch();
    renderSettingsAnchors(settingsCurrentTab);
    restoreSettingsScroll(settingsCurrentTab);
    updateAnchorsActive();
    // 装饰完成后再做按需挂载：只保留当前页 pane，其余移到 detached 存储
    keepOnlyPanes(settingsVisiblePanes(settingsCurrentTab));
    settingsLazyReady = true;
    settingsSnapshot = JSON.stringify(collectSettings());
    updateSettingsDirty();
  });
}
// 设置弹窗：切换左侧导航对应的面板（一页可含多个 pane）
function setSettingsTab(name) {
  // 兼容旧入口传 pane id（keys / data / mobile / chat …）：
  // 先记住 pane 提示（决定二级分段），再映射成所在页。
  const raw = String(name || '');
  const paneHint = (raw && settingsPaneEl(raw)) ? raw : '';
  name = settingsNormalizeTab(raw);
  if (!name || !document.querySelector('#modal .snav-btn[data-tab="' + name + '"]')) {
    name = paneHint ? settingsPageOfPane(paneHint) : 'chat';
  }
  if (settingsCurrentTab && settingsCurrentTab !== name) saveSettingsScroll(settingsCurrentTab);
  $$('#modal .settings-nav .snav-btn').forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  const show = settingsVisiblePanes(name, paneHint);
  show.forEach(attachPane);                 // 目标页的面板可能还在 detached 存储里
  // UX-18 / UX-21：按需挂载的 pane 首次回到 DOM 后补做初始化（快捷键完整说明 / 手机访问绑定）
  if (show.indexOf('keys') >= 0 && typeof hkRenderDoc === 'function') {
    const docBox = document.getElementById('set-hk-doc');
    if (docBox && !docBox.querySelector('.hk-doc-sec')) {
      try { hkRenderDoc('#set-hk-doc'); } catch (e) { /* 忽略 */ }
    }
    if (!document.querySelector('#set-hk-groups .hk-tools')) {
      try { hkRenderPanel('#set-hk-groups', '#set-hk-search'); } catch (e) { /* 忽略 */ }
    }
  }
  if (show.indexOf('mobile') >= 0 && typeof initMobilePane === 'function') {
    try { initMobilePane(); } catch (e) { /* 忽略 */ }
  }
  // 隐藏开发者页：首次进入时才创建面板，并在每次显示时刷新数据
  if (show.indexOf('dev') >= 0) {
    if (typeof window.gmDevOnPageShow === 'function') window.gmDevOnPageShow();
    else if (typeof window.gmLoadDev === 'function') {
      window.gmLoadDev().then(() => {
        if (typeof window.gmDevOnPageShow === 'function') window.gmDevOnPageShow();
      }).catch(() => { /* 开发者页按需加载失败不影响设置其它页 */ });
    }
  }
  // 系统维护页：提前按需加载开发者模块（连点版本号 7 次的入口在这一页）
  if (show.indexOf('data') >= 0 && typeof window.gmLoadDev === 'function'
      && typeof window.gmDevOnPageShow !== 'function') {
    window.gmLoadDev().catch(() => { /* 忽略：仅影响隐藏开发者页 */ });
  }
  // 子代理面板要先挂回 DOM 再加载；否则 loadAgents 找不到 #agents-list 会空列表
  if (show.indexOf('agents') >= 0 && typeof loadAgents === 'function') loadAgents();
  $$('#modal .pane').forEach((pn) => pn.classList.toggle('hidden', show.indexOf(pn.dataset.pane) < 0));
  // 外观页平时是 detached 的：重新挂上时补一次主题卡片状态
  if (name === 'appearance' && typeof syncThemeCards === 'function') {
    const th = normalizeTheme(document.documentElement.getAttribute('data-theme-choice')
      || document.documentElement.getAttribute('data-theme')
      || ((typeof draftCfg !== 'undefined' && draftCfg && draftCfg.theme) || ''));
    syncThemeCards(th);
  }
  // 可见 pane 按页面定义顺序排到内容末尾，避免静态 pane 的 DOM 顺序打乱页面阅读顺序
  const contentEl = $('#modal .settings-content');
  if (contentEl) {
    show.forEach((paneName) => {
      const pane = contentEl.querySelector('.pane[data-pane="' + paneName + '"]');
      if (pane) contentEl.appendChild(pane);
    });
  }
  // 动态面板切页后内容会变（挂载 / 重新拉数据）：索引跟着重建，避免搜不到新条目
  if (settingsLazyReady) {
    buildSettingsSearchIndex();
    const si = $('#settings-search-input');
    if (si && si.value.trim() && typeof runSettingsSearch === 'function') {
      runSettingsSearch(si.value);
    }
  }
  // 窄屏下设置导航自己滚动：把当前分类带进视野，避免「打开了主题页却看不到选中的导航项」
  const activeNav = $('#modal .settings-nav .snav-btn.active');
  if (activeNav && activeNav.scrollIntoView) {
    try { activeNav.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ }
  }
  settingsCurrentTab = name;
  try { localStorage.setItem(SETTINGS_LAST_TAB_KEY, name); } catch (e) { /* 忽略 */ }
  const content = $('#modal .settings-content');
  if (content) content.scrollTop = 0;
  if (content && typeof gmPageIn === 'function') gmPageIn(content);   // 页签切换淡入，不再瞬移
  updateSettingsPageHead(name);
  renderSettingsAnchors(name);
  // 移动端：选中页后进入详情，返回键回分类列表
  const modal = $('#modal');
  if (modal) modal.classList.toggle('mobile-page', window.matchMedia('(max-width: 900px)').matches);
  if (name === 'help') {
    initHelpPane();
    requestAnimationFrame(() => {
      helpSyncHeadHeight(helpPaneEl());
      helpUpdateSpy();
    });
  }
  if (settingsLazyReady) keepOnlyPanes(show);
  if (isOpen($('#modal'))) requestAnimationFrame(() => {
    restoreSettingsScroll(name);
    updateAnchorsActive();
  });
}
/* ---- 设置面板：搜索 + 键盘操作（与「快捷键」面板的说明一一对应）---- */
let settingsSearchIndex = [];
let settingsSearchHits = [];
let settingsSearchSel = 0;
/* 搜索时把没有命中的分类按钮藏起来，清空后恢复（pane → page 映射） */
function filterSettingsNav(paneSet) {
  const pages = paneSet ? new Set(Array.from(paneSet).map(settingsPageOfPane)) : null;
  $$('#modal .settings-nav .snav-btn').forEach((b) => {
    const on = !pages || pages.has(b.dataset.tab);
    b.classList.toggle('hidden', !on);
  });
  $$('#modal .settings-nav .snav-group').forEach((g) => {
    const any = Array.from(g.querySelectorAll('.snav-btn')).some((b) => !b.classList.contains('hidden'));
    g.classList.toggle('hidden', !any);
  });
}
function markSearchText(text, kws) {
  // 与命令中心共用同一套关键词高亮实现（UX-02）
  if (window.gmSearch && typeof window.gmSearch.markKeywords === 'function') {
    return window.gmSearch.markKeywords(text || '', kws);
  }
  let html = escapeHtml(text || '');
  kws.forEach((k) => {
    if (!k) return;
    const re = new RegExp('(' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig');
    html = html.replace(re, '<mark>$1</mark>');
  });
  return html;
}
/* UX-17：给设置表单控件补可访问名称（优先可见标签 → placeholder → 分组标题 → id 兜底）。
   只在控件完全没有 aria-label / aria-labelledby / 关联 label / title 时补，不覆盖已有语义。 */
function labelSettingsControls() {
  allSettingsPanes().forEach((pane) => {
    pane.querySelectorAll('input, select, textarea').forEach((ctl) => {
      if (ctl.type === 'hidden' || ctl.getAttribute('aria-hidden') === 'true') return;
      const has = ctl.getAttribute('aria-label') || ctl.getAttribute('aria-labelledby')
        || (ctl.labels && ctl.labels.length) || ctl.getAttribute('title');
      if (has) return;
      let lab = '';
      const wrapLabel = ctl.closest ? ctl.closest('label') : null;
      if (wrapLabel) lab = String(wrapLabel.textContent || '').trim();
      if (!lab) lab = settingsFieldLabel(ctl);
      if (!lab && ctl.tagName === 'SELECT') {
        const card = ctl.closest ? ctl.closest('.set-card, .preset-row, .range-row, .set-row') : null;
        const head = card && card.querySelector ? card.querySelector('.set-card-head, .set-group, .field-label, h3, h4') : null;
        if (head && head !== ctl && !head.contains(ctl)) lab = String(head.textContent || '').trim().slice(0, 40);
      }
      if (!lab) lab = String(ctl.getAttribute('placeholder') || '').trim();
      if (!lab && ctl.id) lab = ctl.id.replace(/-/g, ' ');
      if (!lab) {
        const row = ctl.closest ? ctl.closest('label, .set-row, .range-row, .preset-row') : null;
        if (row) lab = String(row.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      }
      if (lab) ctl.setAttribute('aria-label', lab.slice(0, 80));
    });
  });
}
function buildSettingsSearchIndex() {
  labelSettingsControls();
  settingsSearchIndex = [];
  $$('#modal .settings-nav .snav-btn').forEach((b) => {
    settingsSearchIndex.push({ pane: b.dataset.tab, el: b, text: b.textContent.trim(), search: b.dataset.search || '' });
  });
  allSettingsPanes().forEach((pane) => {
    const paneName = pane.dataset.pane || '';
    const seen = new Set();
    const push = (el, text, search) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      settingsSearchIndex.push({
        pane: paneName, el: el,
        text: String(text || '').trim().slice(0, 60), search: String(search || ''),
      });
    };
    // 1) 显式标注的同义词（原有行为：精度最高的手工索引）
    pane.querySelectorAll('[data-search]').forEach((el) => {
      push(el, el.textContent.trim().slice(0, 40), el.dataset.search || '');
    });
    // 2) 自动从字段元数据生成（UX-10）：标签 / 分组 / 复选框 + 关联控件的 id / name / placeholder / aria-label
    pane.querySelectorAll('label.field-label, label.check-row, h4.set-group').forEach((el) => {
      if (seen.has(el)) return;
      const ctl = el.querySelector ? el.querySelector('input, select, textarea') : null;
      const meta = [];
      if (ctl) {
        if (ctl.id) meta.push(ctl.id.replace(/-/g, ' '));
        if (ctl.name) meta.push(ctl.name);
        if (ctl.placeholder) meta.push(ctl.placeholder);
        const al = ctl.getAttribute('aria-label');
        if (al) meta.push(al);
        if (ctl.dataset && ctl.dataset.search) meta.push(ctl.dataset.search);
      }
      push(el, el.textContent.trim().slice(0, 60), meta.join(' '));
    });
    // 3) 未被上面覆盖的独立控件：用标签 / aria-label / placeholder / id 兜底一条
    pane.querySelectorAll('input[id], select[id], textarea[id]').forEach((ctl) => {
      if (seen.has(ctl)) return;
      const lab = settingsFieldLabel(ctl);
      const ph = ctl.placeholder || '';
      const al = ctl.getAttribute('aria-label') || '';
      if (!lab && !ph && !al) return;
      const text = lab || al || ph || ctl.id;
      const search = [ctl.id.replace(/-/g, ' '), ctl.name || '', ph, al].join(' ');
      push(ctl, text, search);
    });
  });
}
function settingsPaneName(pane) {
  const pageId = settingsPageOfPane(pane);
  const b = $('#modal .settings-nav .snav-btn[data-tab="' + pageId + '"]');
  return b ? b.textContent.trim() : (pane || '');
}
function resetSettingsSearch() {
  const inp = $('#settings-search-input');
  const box = $('#settings-search-list');
  if (inp) inp.value = '';
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
  settingsSearchHits = [];
  settingsSearchSel = 0;
  filterSettingsNav(null);
}
function runSettingsSearch(q) {
  const box = $('#settings-search-list');
  if (!box) return;
  const kws = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!kws.length) {
    box.classList.add('hidden'); box.innerHTML = '';
    settingsSearchHits = [];
    filterSettingsNav(null);
    return;
  }
  const hits = [];
  settingsSearchIndex.forEach((it) => {
    const hay = (it.text + ' ' + it.search).toLowerCase();
    if (!kws.every((k) => hay.includes(k))) return;
    const inText = kws.every((k) => it.text.toLowerCase().includes(k));
    hits.push({ it: it, score: inText ? 0 : 1 });          // 标签正文命中优先于仅同义词命中
  });
  const order = settingsTabs();
  hits.sort((a, b) => {
    const pa = order.indexOf(settingsPageOfPane(a.it.pane));
    const pb = order.indexOf(settingsPageOfPane(b.it.pane));
    return (pa - pb) || (a.score - b.score);
  });
  settingsSearchHits = hits.slice(0, 20).map((h) => h.it);
  settingsSearchSel = 0;
  filterSettingsNav(new Set(hits.map((h) => h.it.pane)));
  if (!settingsSearchHits.length) {
    box.innerHTML = '<div class="settings-search-empty">无匹配项，试试「密钥」「压缩」「主题」或「语音」</div>';
    box.classList.remove('hidden');
    return;
  }
  box.innerHTML = '<div class="settings-search-count">找到 ' + hits.length + ' 项</div>' +
    settingsSearchHits.map((it, i) =>
      '<div class="settings-search-item' + (i === 0 ? ' sel' : '') + '" data-i="' + i + '">' +
      '<span class="settings-search-pane">' + escapeHtml(settingsPaneName(it.pane)) + '</span>' +
      '<span class="settings-search-text">' + markSearchText(it.text || '', kws) + '</span></div>').join('');
  box.classList.remove('hidden');
}
function settingsSearchMove(delta) {
  if (!settingsSearchHits.length) return;
  settingsSearchSel = Math.max(0, Math.min(settingsSearchHits.length - 1, settingsSearchSel + delta));
  $$('#settings-search-list .settings-search-item').forEach((el, i) => el.classList.toggle('sel', i === settingsSearchSel));
}
function flashSettingsTarget(el) {
  if (!el) return;
  const t = el.closest('.check-row, .field-label, .set-group, .snav-btn') || el;
  t.classList.add('settings-flash');
  setTimeout(() => t.classList.remove('settings-flash'), 900);
}
function settingsJumpTo(pane, el) {
  if (!pane) return;
  setSettingsTab(pane);   // 传 pane 而不是页：由 pane 反查出它所在的页面
  resetSettingsSearch();
  requestAnimationFrame(() => {
    const det = el && el.closest ? el.closest('details') : null;
    if (det) det.open = true;
    const card = el && el.closest ? el.closest('.set-card') : null;
    if (card) setCardCollapsed(card, false, true);      // 命中的卡片若被收起，先展开
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
    flashSettingsTarget(el);
    updateAnchorsActive();
  });
}
// 设置内的键盘操作：Esc 关闭 / Ctrl+S 保存 / ←→ 切分类 / 搜索框内 ↑↓·Enter·Esc
// 用捕获相（true），先于 document 冒泡相上的 GAL、IDE 监听执行，避免互相打架。
function onSettingsKeydown(e) {
  if (_hkRecording) return;                        // 正在录制快捷键 → 键盘交给录制，别切分类 / 关弹窗
  if (isImeComposing(e)) return;                   // 输入法组词时，Enter/Esc 先交给候选框
  const modal = $('#modal');
  if (!modal || modal.classList.contains('hidden')) return;
  const inp = $('#settings-search-input');
  const inSearch = !!inp && document.activeElement === inp;
  if (e.key === 'Escape') {
    e.preventDefault(); e.stopPropagation();
    const hf = $('#help-filter');
    if (hf && document.activeElement === hf && hf.value) {
      hf.value = ''; helpApplyFilter('');          // 先清筛选，别顺手关掉整个设置
    } else if (inSearch && inp.value) {
      inp.value = ''; runSettingsSearch('');
    } else {
      closeModal();
    }
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  const k = (e.key || '').toLowerCase();
  if (mod && k === 'k') {                          // 设置内搜索：Ctrl/Cmd+K
    e.preventDefault(); e.stopPropagation();
    if (inp) { inp.focus(); inp.select(); }
    return;
  }
  if (mod && (k === 's' || k === 'p')) {          // 顺带吞掉 Ctrl+P / Ctrl+Shift+P，防 IDE 面板叠在弹窗上
    e.preventDefault(); e.stopPropagation();
    if (k === 's') saveModal();
    return;
  }
  if (inSearch) {
    if (e.key === 'ArrowDown') { e.preventDefault(); settingsSearchMove(1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); settingsSearchMove(-1); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      const it = settingsSearchHits[settingsSearchSel];
      if (it) settingsJumpTo(it.pane, it.el);
      return;
    }
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    const cur = $$('#modal .settings-nav .snav-btn').find((b) => b.classList.contains('active'));
    const tabs = settingsTabs();
    const i = cur ? tabs.indexOf(cur.dataset.tab) : -1;
    if (i < 0) return;
    const next = e.key === 'ArrowRight'
      ? Math.min(tabs.length - 1, i + 1)
      : Math.max(0, i - 1);
    e.preventDefault();
    setSettingsTab(tabs[next]);
    // 焦点跟着当前分类走；窄屏切页后导航会收起，改把焦点交给「返回」按钮
    const nb = $$('#modal .settings-nav .snav-btn').find((b) => b.dataset.tab === tabs[next]);
    if (nb && nb.offsetParent !== null) {
      nb.focus();
    } else {
      const back = $('#settings-back');
      if (back && back.offsetParent !== null) back.focus();
    }
  }
}
function setupSettingsSearch() {
  const inp = $('#settings-search-input');
  const box = $('#settings-search-list');
  if (!inp || !box) return;
  // 手机端：详情页返回分类列表；回到桌面宽度时清掉移动态
  const back = $('#settings-back');
  if (back && !back.dataset.bound) {
    back.dataset.bound = '1';
    back.onclick = () => {
      const modal = $('#modal');
      if (modal) modal.classList.remove('mobile-page');
      const active = $('#modal .settings-nav .snav-btn.active');
      if (active && active.focus) active.focus();
    };
  }
  window.addEventListener('resize', () => {
    if (window.innerWidth > 900) {
      const modal = $('#modal');
      if (modal) modal.classList.remove('mobile-page');
    }
  }, { passive: true });
  inp.addEventListener('input', () => runSettingsSearch(inp.value));
  inp.addEventListener('focus', () => { if (inp.value) runSettingsSearch(inp.value); });
  box.addEventListener('click', (e) => {
    const item = e.target.closest('.settings-search-item');
    if (!item) return;
    const it = settingsSearchHits[Number(item.dataset.i)];
    if (it) settingsJumpTo(it.pane, it.el);
  });
  // 「系统维护」页
  const openData = $('#app-open-data');
  if (openData) openData.onclick = openDataDir;
  const diagnostics = $('#app-diagnostics');
  if (diagnostics) diagnostics.onclick = exportDiagnostics;
  const healthRefresh = $('#health-refresh');
  if (healthRefresh) healthRefresh.onclick = loadHealth;
  const ciRefresh = $('#codeindex-refresh');
  if (ciRefresh) ciRefresh.onclick = codeindexRefresh;
  const ciRebuild = $('#codeindex-rebuild');
  if (ciRebuild) ciRebuild.onclick = codeindexRebuild;
  const backup = $('#app-backup');
  if (backup) backup.onclick = () => {
    if (typeof workOpenBackupDialog === 'function') { workOpenBackupDialog(); return; }
    // 工作台脚本按需加载：首次点备份时再拉取，拉取成功后直接打开弹窗
    if (typeof window.gmLoadGroup === 'function') {
      window.gmLoadGroup('work').then(() => {
        if (typeof workOpenBackupDialog === 'function') workOpenBackupDialog();
        else toast('备份与恢复在工作台里');
      }).catch((e) => {
        toast('备份与恢复加载失败：' + ((e && e.message) || e), 'error', {
          action: { label: '重试', run: () => { if (backup) backup.click(); } },
        });
      });
      return;
    }
    toast('备份与恢复在工作台里');
  };
  const compactSessions = $('#app-compact-sessions');
  if (compactSessions) compactSessions.onclick = async () => {
    const status = $('#app-storage-status');
    const setStatus = (t) => { if (status) status.textContent = t; };
    const mb = (n) => (Number(n || 0) / 1048576).toFixed(1) + ' MB';
    compactSessions.disabled = true;
    setStatus('正在检查会话存储…');
    try {
      const dry = await api('/api/storage/compact', { apply: false });
      if (!dry.ok) throw new Error(dry.error || '检查失败');
      const stats = dry.stats || {};
      if (!stats.messages) {
        setStatus('当前会话缓存：' + mb(dry.before) + '，没有可压缩的正文副本。');
        toast('会话存储已经很干净');
        return;
      }
      const ok = await appConfirm(
        '可压缩 ' + stats.messages + ' 条消息：' + mb(dry.before)
        + ' → ' + mb(dry.after) + '。\n\n只会移除附件正文的重复副本 / 二进制乱码，不删消息；写回前会自动备份会话缓存目录。确定继续？',
        { okText: '压缩并写回' });
      if (!ok) { setStatus('已取消。'); return; }
      setStatus('正在压缩并写回…');
      const r = await api('/api/storage/compact', { apply: true });
      if (!r.ok) throw new Error(r.error || '压缩失败');
      setStatus('已压缩：' + mb(r.before) + ' → ' + mb(r.after)
        + (r.backup ? '，备份已生成。' : '。'));
      toast('会话存储已压缩', 'success');
    } catch (e) {
      setStatus('压缩失败：' + (e && e.message ? e.message : e));
      toastErr('压缩会话失败', e);
    } finally {
      compactSessions.disabled = false;
    }
  };
  // ---- 磁盘占用：只读扫描（按目录列体积） ----
  const fmtMb = (n) => (Number(n || 0) / 1048576).toFixed(1) + ' MB';
  const diskScan = $('#disk-scan');
  if (diskScan) diskScan.onclick = async () => {
    const body = $('#disk-body');
    const at = $('#disk-at');
    diskScan.disabled = true;
    if (body) body.textContent = '正在扫描…';
    try {
      const r = await api('/api/storage/usage');
      if (!r.ok) throw new Error(r.error || '扫描失败');
      const rows = (r.dirs || []).filter((x) => x.bytes > 0);
      const html = rows.map((x) => '<div class="health-row"><span>' + escapeHtml(x.name)
        + '</span><b>' + fmtMb(x.bytes) + '</b><i class="hint">' + (x.files || 0)
        + ' 个文件</i></div>').join('');
      if (body) {
        body.innerHTML = (html || '<div class="health-sub">数据目录是空的。</div>')
          + '<div class="health-row"><span>合计</span><b>' + fmtMb(r.total) + '</b></div>'
          + (r.partial ? '<div class="health-sub">目录太大，统计提前结束（数值偏小）。</div>' : '');
      }
      if (at) at.textContent = '统计于 ' + new Date().toLocaleTimeString();
    } catch (e) {
      if (body) body.textContent = '扫描失败：' + (e && e.message ? e.message : e);
    } finally {
      diskScan.disabled = false;
    }
  };
  // ---- 事件日志压缩 / 孤儿目录清理 ----
  const pruneCheck = $('#prune-check');
  const pruneApply = $('#prune-apply');
  const pruneStatus = $('#prune-status');
  const setPrune = (t) => { if (pruneStatus) pruneStatus.textContent = t; };
  let pruneReady = false;
  const describePrune = (r) => {
    const ev = r.events || {};
    const orph = r.orphans || {};
    return '可压缩事件日志：' + (ev.candidates || 0) + ' 个会话 '
      + fmtMb(ev.before || 0) + ' → ' + fmtMb(ev.after || 0)
      + '；孤儿目录：' + (orph.count || 0) + ' 个，' + fmtMb(orph.bytes || 0);
  };
  if (pruneCheck) pruneCheck.onclick = async () => {
    pruneCheck.disabled = true;
    pruneReady = false;
    if (pruneApply) pruneApply.disabled = true;
    setPrune('正在检查事件日志…');
    try {
      const r = await api('/api/storage/maintenance', { apply: false });
      if (!r.ok) throw new Error(r.error || '检查失败');
      const hasWork = ((r.events || {}).candidates || 0) > 0
        || ((r.orphans || {}).count || 0) > 0;
      setPrune(describePrune(r)
        + (hasWork ? '。确认后点「备份并清理」。' : '。目前没有可回收的内容。'));
      pruneReady = hasWork;
      if (pruneApply) pruneApply.disabled = !hasWork;
    } catch (e) {
      setPrune('检查失败：' + (e && e.message ? e.message : e));
    } finally {
      pruneCheck.disabled = false;
    }
  };
  if (pruneApply) pruneApply.onclick = async () => {
    if (!pruneReady) return;
    const ok = await appConfirm('会先备份到 data/event_prune_backup/，再重写事件日志并移走孤儿目录。\n确定继续？',
      { okText: '备份并清理', danger: true });
    if (!ok) return;
    pruneApply.disabled = true;
    setPrune('正在备份并清理…（体积大时可能要十几秒）');
    try {
      const r = await api('/api/storage/maintenance', { apply: true });
      if (!r.ok) throw new Error(r.error || '清理失败');
      setPrune('已清理：事件日志 ' + (r.done || 0) + ' 个会话，孤儿目录 ' + (r.moved || 0) + ' 个'
        + (r.backup ? '；备份在 ' + r.backup : '') + '。');
      toast('事件日志已压缩', 'success');
      pruneReady = false;
    } catch (e) {
      setPrune('清理失败：' + (e && e.message ? e.message : e));
      toastErr('清理事件日志失败', e);
    }
  };
  const resetAll = $('#app-reset-all');
  if (resetAll) resetAll.onclick = resetAllSettings;
  const ctxMenu = $('#app-context-menu');
  if (ctxMenu) ctxMenu.onclick = toggleContextMenu;
  const resetPage = $('#settings-page-reset');
  if (resetPage) resetPage.onclick = resetCurrentSettingsPage;
  // 任何输入 / 选择都重算「未保存的改动」（弹窗内的搜索框不算）
  const modal = $('#modal');
  if (modal) {
    const onEdit = (e) => { if (e.target.closest && e.target.closest('.pane')) queueDirtyCheck(); };
    modal.addEventListener('input', onEdit);
    modal.addEventListener('change', onEdit);
    // 卡片：标题行点击折叠 / 展开；右上角两个按钮分别恢复本节默认、折叠
    modal.addEventListener('click', (e) => {
      const card = e.target.closest && e.target.closest('.set-card');
      if (!card) return;
      const act = e.target.closest('.set-card-act');
      if (act) {
        if (act.dataset.act === 'collapse-card') {
          setCardCollapsed(card, foldIsOpen(card, 'collapsed'), true);
        } else if (act.dataset.act === 'reset-card') {
          resetSettingsCard(card);
        }
        return;
      }
      if (e.target.closest('.set-card-head')) {
        setCardCollapsed(card, foldIsOpen(card, 'collapsed'), true);
      }
    });
  }
  // 全局规则：展开 / 删除按钮走事件委托（规则行是动态生成的）
  const rulesBox = $('#profile-rules');
  if (rulesBox) {
    rulesBox.addEventListener('click', (e) => {
      const expand = e.target.closest && e.target.closest('[data-act="rule-expand"]');
      if (expand) {
        const row = expand.closest('.rule-item');
        if (!row) return;
        syncProfileRuleOpen(row, !row.classList.contains('open'));
        return;
      }
      const del = e.target.closest && e.target.closest('[data-act="rule-del"]');
      if (!del) return;
      const row = del.closest('.rule-item');
      if (!row) return;
      row.remove();
      if (!rulesBox.querySelector('.rule-item')) renderProfileRules([]);
      else renumberProfileRules();
      updateSettingsDirty();
    });
    rulesBox.addEventListener('change', (e) => {
      const cb = e.target;
      if (!cb || cb.dataset.act !== 'rule-toggle') return;
      const row = cb.closest('.rule-item');
      if (row) row.classList.toggle('off', !cb.checked);
    });
  }
  const addRule = $('#profile-rule-add');
  if (addRule) {
    addRule.onclick = () => {
      addProfileRule();
      updateSettingsDirty();
    };
  }
}
/* 分组加载完成后把全局 openModal 换成真实实现（settings-boot.js 的包装直接转发） */
window.openModalReal = openModalReal;
window.openModal = openModalReal;
