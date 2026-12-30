'use strict';
/* ============================================================
   开发者模式（隐藏入口）
   ------------------------------------------------------------
   入口：设置 → 系统维护 → 应用信息 → 连续点击「版本」7 次。
   解锁后设置导航出现「开发者」页，提供：
   1) 原始配置 JSON 编辑（读 / 校验 / 保存 config.json）
   2) 运行诊断与排障（app info / health / 流事件 / 导出诊断包 / 重载）
   3) 实验开关（localStorage 文本开关，内置 3 个实际生效的钩子）
   4) 调试控制台（JS 表达式求值 + 直接调用后端 API）
   全部为浏览器端本地能力，不新增后端接口；解锁状态只存本机 localStorage。
   ============================================================ */
(function () {
  const DEV_LS_KEY = 'gm.devMode.v1';
  const DEV_FLAGS_KEY = 'gm.devFlags.v1';
  const SETTINGS_LAST_TAB = 'settings_last_tab';
  const DEV_TAP_NEED = 7;
  const DEV_TAP_RESET_MS = 2500;
  const DEV_OUT_LIMIT = 24000;

  const DEV_PAGE = {
    id: 'dev', group: '系统', title: '开发者',
    desc: '隐藏调试工具：原始配置、运行诊断、实验开关与调试控制台',
    panes: ['dev'],
  };

  const DEV_BUILTIN_FLAGS = [
    { id: 'disable_motion', label: '关闭界面动效', desc: '禁用过渡与动画，便于截图与排查卡顿；关闭后立即恢复。' },
    { id: 'stream_obs_verbose', label: '保留更多流事件', desc: '把 window.__gmStreamObs 的缓冲上限从 200 提到 2000 条。' },
    { id: 'log_api', label: '记录 API 调用', desc: '在浏览器控制台输出每次 api() 请求的方法、耗时与状态，并保留到 gmDev.apiLogs()。' },
  ];

  const DEV_PANE_HTML = `
    <h4 class="set-group">原始配置（config.json）</h4>
    <p class="hint">直接读 / 写后端配置：保存按顶层键合并，API Key 显示为 *** 表示保持不变；会写一条配置历史，可回滚。保存后其它页未保存的改动会以这里为准。</p>
    <div class="dev-row">
      <button id="dev-config-reload" class="dev-btn" type="button">重新读取</button>
      <button id="dev-config-format" class="dev-btn" type="button">格式化</button>
      <button id="dev-config-save" class="dev-btn primary" type="button">保存配置</button>
      <button id="dev-config-copy" class="dev-btn" type="button">复制</button>
      <span id="dev-config-status" class="hint">未加载</span>
    </div>
    <textarea id="dev-config-json" class="dev-json" rows="16" spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="点击「重新读取」载入当前配置"></textarea>

    <h4 class="set-group">运行诊断与排障</h4>
    <p class="hint">汇总版本 / 环境 / 运行状态 / 本地状态，并可导出脱敏诊断包、打开数据目录、重连事件推送或重载界面。</p>
    <div class="dev-row">
      <button id="dev-diag-refresh" class="dev-btn" type="button">刷新诊断</button>
      <button id="dev-diag-export" class="dev-btn" type="button">导出诊断包</button>
      <button id="dev-open-data" class="dev-btn" type="button">打开数据目录</button>
      <button id="dev-reconnect-sse" class="dev-btn" type="button">重连事件推送</button>
      <button id="dev-reload" class="dev-btn danger" type="button">重新加载界面</button>
    </div>
    <pre id="dev-diag-body" class="dev-pre">点击「刷新诊断」读取。</pre>
    <div class="dev-sub">最近流事件（window.__gmStreamObs）</div>
    <pre id="dev-obs-body" class="dev-pre dev-pre-sm">—</pre>

    <h4 class="set-group">实验开关 / Feature flags</h4>
    <p class="hint">开关保存在本机 localStorage（键 <code>gm.devFlags.v1</code>）；代码里可用 <code>gmDevFlag('名称', 默认值)</code> 读取。</p>
    <div id="dev-flags-list" class="dev-flags"></div>
    <div class="dev-row">
      <input id="dev-flag-new" class="field-input dev-input" type="text" placeholder="自定义开关名，如 exp_xxx" spellcheck="false" autocomplete="off">
      <button id="dev-flag-add" class="dev-btn" type="button">添加开关</button>
    </div>
    <p class="hint">自定义开关供后续代码或控制台读取；退出开发者模式后所有实验效果立即停用。</p>

    <h4 class="set-group">调试控制台</h4>
    <p class="hint">JS 支持表达式或带 return 的语句（可 await，Ctrl+Enter 执行）；API 调用直连后端并自动带鉴权头。</p>
    <div class="dev-row">
      <select id="dev-console-kind" class="field-input dev-select" aria-label="控制台类型">
        <option value="js">JS 表达式</option>
        <option value="api">API 调用</option>
      </select>
      <button id="dev-console-run" class="dev-btn primary" type="button">执行</button>
      <button id="dev-console-clear" class="dev-btn" type="button">清空输出</button>
    </div>
    <div id="dev-console-js" class="dev-console-pane">
      <textarea id="dev-console-input" class="dev-json dev-json-sm" rows="4" spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="// 例：state.sessions.current 或 notifyCfg() 或 await api('/api/health', null, { method: 'GET' })"></textarea>
      <div class="dev-row dev-quick">
        <button class="dev-btn" type="button" data-dev-quick="state">state 摘要</button>
        <button class="dev-btn" type="button" data-dev-quick="notify">notifyCfg()</button>
        <button class="dev-btn" type="button" data-dev-quick="obs">最近流事件</button>
      </div>
    </div>
    <div id="dev-console-api" class="dev-console-pane hidden">
      <div class="dev-row">
        <select id="dev-api-method" class="field-input dev-select" aria-label="请求方法">
          <option value="GET">GET</option>
          <option value="POST">POST</option>
        </select>
        <input id="dev-api-path" class="field-input dev-input" type="text" value="/api/health" spellcheck="false" autocomplete="off">
      </div>
      <textarea id="dev-api-body" class="dev-json dev-json-sm" rows="4" spellcheck="false" autocapitalize="off" autocomplete="off" placeholder='{"op":"current"}'></textarea>
    </div>
    <pre id="dev-console-out" class="dev-pre" role="log" aria-live="polite">尚无输出。</pre>

    <h4 class="set-group">隐藏开发者模式</h4>
    <p class="hint">隐藏后「开发者」页从设置导航移除，实验开关立即停用；再次连点「系统维护 → 应用信息 → 版本」7 次可重新解锁。</p>
    <div class="dev-row">
      <button id="dev-relock" class="dev-btn danger" type="button">隐藏入口并退出开发者模式</button>
    </div>
  `;

  const DEV = {
    els: null,
    pane: null,
    apiLogs: [],
    consoleEntries: [],
    skipShow: false,
    taps: 0,
    tapAt: 0,
    tapTimer: 0,
  };

  let isDevUnlocked = function () {
    try { return localStorage.getItem(DEV_LS_KEY) === '1'; } catch (e) { return false; }
  };

  function devGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function devSet(key, val) {
    try { localStorage.setItem(key, val); return true; } catch (e) { return false; }
  }
  function devDel(key) {
    try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }

  /* ---------------- 实验开关存储 ---------------- */
  function devFlagsRead() {
    try {
      const raw = JSON.parse(devGet(DEV_FLAGS_KEY) || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (e) { return {}; }
  }
  function devFlagsWrite(map) {
    devSet(DEV_FLAGS_KEY, JSON.stringify(map || {}));
  }
  function devFlagValue(name, def) {
    const map = devFlagsRead();
    return Object.prototype.hasOwnProperty.call(map, name) ? !!map[name] : !!def;
  }
  function devSetFlag(name, on) {
    const map = devFlagsRead();
    map[name] = !!on;
    devFlagsWrite(map);
    applyDevEffects();
    syncDevFlagCheckbox(name, on);
  }
  /* 只同步对应复选框，不整表重绘：切换开关时焦点与滚动位置保持不动。 */
  function syncDevFlagCheckbox(name, on) {
    const list = DEV.els && DEV.els.flagsList;
    if (!list) return;
    list.querySelectorAll('input[data-flag]').forEach(function (cb) {
      if (cb.dataset.flag === name) cb.checked = !!on;
    });
  }
  function devLogApi(path, method, status, ms, error) {
    try {
      const item = {
        at: Date.now(), method: String(method || ''), path: String(path || ''),
        status: Number(status) || 0, ms: Math.round(Number(ms) || 0),
        error: error ? String(error) : '',
      };
      DEV.apiLogs.push(item);
      if (DEV.apiLogs.length > 200) DEV.apiLogs.shift();
      if (typeof console !== 'undefined' && console.debug) {
        console.debug('[dev api]', item.method, item.path, item.status || (item.error ? 'ERR' : ''), item.ms + 'ms');
      }
    } catch (e) { /* ignore */ }
  }
  /* 实验开关的实际副作用：关闭动效 / API 调用日志 / 全局读取函数。 */
  function applyDevEffects() {
    const unlocked = isDevUnlocked();
    const flags = unlocked ? devFlagsRead() : {};
    try {
      document.documentElement.classList.toggle('dev-no-motion', unlocked && !!flags.disable_motion);
    } catch (e) { /* ignore */ }
    if (unlocked && flags.log_api) {
      window.gmDevLogApi = devLogApi;
    } else if (window.gmDevLogApi) {
      try { delete window.gmDevLogApi; } catch (e) { window.gmDevLogApi = undefined; }
    }
    if (unlocked) {
      window.gmDevFlag = function (name, def) { return devFlagValue(name, def); };
    } else if (window.gmDevFlag) {
      try { delete window.gmDevFlag; } catch (e) { window.gmDevFlag = undefined; }
    }
  }

  /* ---------------- 设置页注册 / 隐藏 ---------------- */
  function devPageRegistered() {
    return typeof settingsPageConf === 'function' && !!settingsPageConf('dev');
  }
  function registerDevPage() {
    if (!devPageRegistered() && typeof SETTINGS_PAGES !== 'undefined') {
      SETTINGS_PAGES.push(DEV_PAGE);
      if (typeof SETTINGS_PAGE_META !== 'undefined') {
        SETTINGS_PAGE_META.dev = [DEV_PAGE.title, DEV_PAGE.desc];
      }
    }
    const nav = document.querySelector('#modal .settings-nav');
    let btn = document.querySelector('#modal .settings-nav .snav-btn[data-tab="dev"]');
    if (!btn && nav) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'snav-btn';
      btn.dataset.tab = 'dev';
      btn.dataset.search = '开发者 dev debug 隐藏 调试 原始配置 诊断 实验 开关 控制台';
      btn.innerHTML = '<svg class="ic"><use href="#i-debug"/></svg>开发者';
      const groups = nav.querySelectorAll('.snav-group');
      const host = groups.length ? groups[groups.length - 1] : nav;
      host.appendChild(btn);
      btn.onclick = function () {
        if (typeof setSettingsTab === 'function') setSettingsTab('dev');
        const modal = document.querySelector('#modal');
        if (modal && modal.classList.contains('mobile-page')) {
          const back = document.querySelector('#settings-back');
          if (back && back.offsetParent !== null) back.focus();
        }
      };
    }
    if (typeof buildSettingsSearchIndex === 'function') buildSettingsSearchIndex();
  }
  function unregisterDevPage() {
    if (typeof SETTINGS_PAGES !== 'undefined') {
      const i = SETTINGS_PAGES.findIndex(function (p) { return p && p.id === 'dev'; });
      if (i >= 0) SETTINGS_PAGES.splice(i, 1);
    }
    if (typeof SETTINGS_PAGE_META !== 'undefined') {
      try { delete SETTINGS_PAGE_META.dev; } catch (e) { SETTINGS_PAGE_META.dev = undefined; }
    }
    const btn = document.querySelector('#modal .settings-nav .snav-btn[data-tab="dev"]');
    if (btn) btn.remove();
    const pane = document.querySelector('#modal .pane[data-pane="dev"]');
    if (pane) {
      try {
        if (typeof SETTINGS_FIELD_INDEX !== 'undefined') {
          pane.querySelectorAll('[id]').forEach(function (el) {
            if (SETTINGS_FIELD_INDEX.get(el.id) === el) SETTINGS_FIELD_INDEX.delete(el.id);
          });
        }
      } catch (e) { /* ignore */ }
      pane.remove();
    }
    try { if (typeof forgetPane === 'function') forgetPane('dev'); } catch (e) { /* ignore */ }
    if (devGet(SETTINGS_LAST_TAB) === 'dev') devDel(SETTINGS_LAST_TAB);
    DEV.els = null;
    DEV.pane = null;
  }
  function ensureDevPane() {
    if (typeof settingsPaneEl === 'function' && settingsPaneEl('dev')) return;
    const content = document.querySelector('#modal .settings-content');
    if (!content) return;
    const pane = document.createElement('section');
    pane.className = 'pane hidden';
    pane.dataset.pane = 'dev';
    pane.innerHTML = DEV_PANE_HTML;
    content.appendChild(pane);
    DEV.pane = pane;
    bindDevPane(pane);
    if (typeof decorateSettingsPanes === 'function') decorateSettingsPanes();
    if (typeof applySettingsMeta === 'function') applySettingsMeta();
    if (typeof buildSettingsSearchIndex === 'function') buildSettingsSearchIndex();
  }

  /* ---------------- 页面行为 ---------------- */
  function devConfigStatus(text, cls) {
    const el = DEV.els && DEV.els.configStatus;
    if (!el) return;
    el.textContent = String(text || '');
    el.classList.toggle('err', cls === 'err');
    el.classList.toggle('ok', cls === 'ok');
  }
  async function loadDevConfig() {
    const ta = DEV.els && DEV.els.configJson;
    if (!ta) return;
    devConfigStatus('读取中…', '');
    try {
      const r = await api('/api/settings', { op: 'current' });
      if (!r || !r.ok || !r.config) throw new Error((r && r.error) || '读取失败');
      ta.value = JSON.stringify(r.config, null, 2);
      devConfigStatus('已读取 · ' + Object.keys(r.config).length + ' 个键（*** 保持不变）', '');
    } catch (e) {
      devConfigStatus('读取失败：' + ((e && e.message) || e), 'err');
    }
  }
  function formatDevConfig() {
    const ta = DEV.els && DEV.els.configJson;
    if (!ta) return;
    try {
      ta.value = JSON.stringify(JSON.parse(ta.value), null, 2);
      devConfigStatus('已格式化', '');
    } catch (e) {
      devConfigStatus('JSON 解析失败：' + e.message, 'err');
      toast('JSON 解析失败', 'error');
    }
  }
  async function saveDevConfig() {
    const ta = DEV.els && DEV.els.configJson;
    const btn = DEV.els && DEV.els.configSave;
    if (!ta) return;
    let parsed;
    try { parsed = JSON.parse(ta.value); } catch (e) {
      devConfigStatus('JSON 解析失败：' + e.message, 'err');
      toast('JSON 解析失败', 'error');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      devConfigStatus('配置必须是一个 JSON 对象', 'err');
      toast('配置必须是对象', 'error');
      return;
    }
    if (btn) btn.disabled = true;
    devConfigStatus('保存中…', '');
    try {
      const r = await api('/api/settings', { op: 'save', config: parsed, source: 'dev-raw-config' });
      if (!r || !r.ok) throw new Error((r && r.error) || '保存失败');
      let fresh = parsed;
      try {
        const cur = await api('/api/settings', { op: 'current' });
        if (cur && cur.ok && cur.config) fresh = cur.config;
      } catch (e) { /* 回读失败就用提交值 */ }
      state.config = fresh;
      draftCfg = typeof deepCopy === 'function' ? deepCopy(fresh) : fresh;
      if (typeof draftProfile === 'undefined' || !draftProfile) {
        draftProfile = typeof deepCopy === 'function' ? deepCopy(state.profile || {}) : (state.profile || {});
      }
      // 重建动态面板与静态表单，避免其它页的旧控件把刚改的键写回
      if (typeof rebuildSettingsFromDraft === 'function') {
        DEV.skipShow = true;
        rebuildSettingsFromDraft();
      } else if (typeof fillStaticSettings === 'function') {
        fillStaticSettings(draftCfg, draftProfile);
      }
      if (typeof syncReminderSwitches === 'function') syncReminderSwitches();
      if (typeof syncNotifyCenterChrome === 'function') syncNotifyCenterChrome();
      if (typeof applyTheme === 'function' && state.config.theme) {
        try { applyTheme(state.config.theme); } catch (e) { /* ignore */ }
      }
      if (typeof applyVisualPrefs === 'function') { try { applyVisualPrefs(state.config); } catch (e) { /* ignore */ } }
      if (typeof syncSearchPill === 'function') { try { syncSearchPill(); } catch (e) { /* ignore */ } }
      if (typeof syncAgentUI === 'function') { try { syncAgentUI(); } catch (e) { /* ignore */ } }
      if (typeof updateStatusLine === 'function') { try { updateStatusLine(); } catch (e) { /* ignore */ } }
      if (typeof clearSettingsDraft === 'function') { try { clearSettingsDraft(); } catch (e) { /* ignore */ } }
      try { settingsSnapshot = JSON.stringify(collectSettings()); } catch (e) { /* ignore */ }
      if (typeof updateSettingsDirty === 'function') updateSettingsDirty();
      ta.value = JSON.stringify(fresh, null, 2);
      const n = Array.isArray(r.changed) ? r.changed.length : 0;
      devConfigStatus('已保存 · 修改 ' + n + ' 个键' + (r.history_id ? ' · 历史 ' + r.history_id : ''), 'ok');
      loadDevDiag();
      toast('配置已保存', 'success');
    } catch (e) {
      devConfigStatus('保存失败：' + ((e && e.message) || e), 'err');
      toastErr('保存配置', e);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderDevObs() {
    const box = DEV.els && DEV.els.obsBody;
    if (!box) return;
    const arr = Array.isArray(window.__gmStreamObs) ? window.__gmStreamObs.slice(-40) : [];
    if (!arr.length) { box.textContent = '（暂无流事件）'; return; }
    box.textContent = arr.map(function (e) {
      const t = new Date(Number(e && e.t) || 0).toLocaleTimeString();
      let data = '';
      try { data = e && e.data ? ' ' + JSON.stringify(e.data) : ''; } catch (err) { data = ''; }
      return t + '  ' + String((e && e.tag) || '') + data;
    }).join('\n');
  }
  async function loadDevDiag() {
    const box = DEV.els && DEV.els.diagBody;
    if (!box) return;
    box.textContent = '读取中…';
    const info = await api('/api/app/info').catch(function (e) { return { error: String((e && e.message) || e) }; });
    const health = await api('/api/health', null, { method: 'GET' }).catch(function (e) { return { error: String((e && e.message) || e) }; });
    const local = {
      uiMode: (typeof state !== 'undefined' && state && state.uiMode) || '',
      currentSession: (typeof state !== 'undefined' && state && state.sessions && state.sessions.current) || '',
      sessions: (typeof state !== 'undefined' && state && state.sessions && state.sessions.sessions || []).length,
      viewport: window.innerWidth + 'x' + window.innerHeight,
      streamObs: (window.__gmStreamObs || []).length,
      devFlags: devFlagsRead(),
      notify: typeof notifyCfg === 'function' ? notifyCfg() : null,
    };
    box.textContent = JSON.stringify({ app: info, health: health, local: local }, null, 2);
    renderDevObs();
  }

  function renderDevFlags() {
    const list = DEV.els && DEV.els.flagsList;
    if (!list) return;
    const flags = devFlagsRead();
    const rows = DEV_BUILTIN_FLAGS.map(function (f) {
      return { id: f.id, label: f.label, desc: f.desc, builtin: true };
    });
    Object.keys(flags).forEach(function (name) {
      if (DEV_BUILTIN_FLAGS.some(function (f) { return f.id === name; })) return;
      rows.push({ id: name, label: name, desc: '自定义开关（gmDevFlag("' + name + '", 默认值)）', builtin: false });
    });
    list.innerHTML = '';
    rows.forEach(function (f) {
      const row = document.createElement('div');
      row.className = 'dev-flag-row';
      const label = document.createElement('label');
      label.className = 'check-row dev-flag-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!flags[f.id];
      cb.dataset.flag = f.id;
      cb.setAttribute('aria-label', f.label);
      cb.addEventListener('change', function () { devSetFlag(f.id, cb.checked); });
      const text = document.createElement('span');
      text.className = 'dev-flag-text';
      const b = document.createElement('b');
      b.textContent = f.label;
      const small = document.createElement('small');
      small.textContent = f.desc;
      text.appendChild(b);
      text.appendChild(small);
      label.appendChild(cb);
      label.appendChild(text);
      row.appendChild(label);
      if (!f.builtin) {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'dev-btn dev-flag-del';
        del.textContent = '删除';
        del.addEventListener('click', function () {
          const map = devFlagsRead();
          delete map[f.id];
          devFlagsWrite(map);
          applyDevEffects();
          renderDevFlags();
        });
        row.appendChild(del);
      }
      list.appendChild(row);
    });
  }
  function addDevFlag() {
    const input = DEV.els && DEV.els.flagNew;
    if (!input) return;
    const name = input.value.trim();
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,48}$/.test(name)) {
      toast('开关名只支持字母开头，可含字母数字下划线点横线', 'error');
      return;
    }
    if (DEV_BUILTIN_FLAGS.some(function (f) { return f.id === name; })) {
      toast('该名称是内置开关', 'error');
      return;
    }
    const map = devFlagsRead();
    if (Object.prototype.hasOwnProperty.call(map, name)) {
      toast('开关已存在', 'error');
      return;
    }
    map[name] = false;
    devFlagsWrite(map);
    input.value = '';
    renderDevFlags();
    toast('已添加开关：' + name);
  }

  function devFormatValue(v) {
    if (v === undefined) return 'undefined';
    if (typeof v === 'string') return v;
    if (typeof v === 'function') return '[Function ' + (v.name || 'anonymous') + ']';
    if (typeof v === 'symbol') return String(v);
    try {
      const s = JSON.stringify(v, null, 2);
      return s === undefined ? String(v) : s;
    } catch (e) {
      return String(v);
    }
  }
  function devClamp(text) {
    const s = String(text == null ? '' : text);
    return s.length > DEV_OUT_LIMIT ? s.slice(0, DEV_OUT_LIMIT) + '\n…（已截断）' : s;
  }
  function renderDevConsole() {
    const out = DEV.els && DEV.els.consoleOut;
    if (!out) return;
    if (!DEV.consoleEntries.length) { out.textContent = '尚无输出。'; return; }
    let total = 0;
    const parts = [];
    for (let i = DEV.consoleEntries.length - 1; i >= 0; i--) {
      const en = DEV.consoleEntries[i];
      const block = '[' + en.at + '] ' + en.title + '\n' + en.text;
      if (parts.length && total + block.length > 40000) break;
      parts.unshift(block);
      total += block.length;
    }
    out.textContent = parts.join('\n\n');
    out.scrollTop = out.scrollHeight;
  }
  function devConsoleAppend(title, text) {
    DEV.consoleEntries.push({
      at: new Date().toLocaleTimeString(), title: String(title || ''), text: devClamp(text),
    });
    if (DEV.consoleEntries.length > 30) DEV.consoleEntries.shift();
    renderDevConsole();
  }
  async function devEval(code) {
    const AF = Object.getPrototypeOf(async function () {}).constructor;
    let fn;
    try {
      fn = new AF('return (' + code + '\n);');
    } catch (e) {
      fn = new AF(code);
    }
    return await fn();
  }
  async function runDevJs() {
    const inp = DEV.els && DEV.els.consoleInput;
    if (!inp) return;
    const code = inp.value.trim();
    if (!code) { devConsoleAppend('JS', '（空表达式）'); return; }
    const label = 'JS › ' + code.split('\n')[0].slice(0, 80);
    try {
      const v = await devEval(code);
      devConsoleAppend(label, devFormatValue(v));
    } catch (e) {
      devConsoleAppend(label, '错误：' + String((e && e.stack) || e || ''));
    }
  }
  async function runDevApi() {
    const methodEl = DEV.els && DEV.els.apiMethod;
    const pathEl = DEV.els && DEV.els.apiPath;
    const bodyEl = DEV.els && DEV.els.apiBody;
    if (!methodEl || !pathEl) return;
    const method = methodEl.value === 'GET' ? 'GET' : 'POST';
    const path = pathEl.value.trim();
    if (!path || path.charAt(0) !== '/') {
      devConsoleAppend('API', '错误：路径需以 / 开头，例如 /api/health');
      return;
    }
    let payload;
    const bodyText = bodyEl ? bodyEl.value.trim() : '';
    if (method === 'POST') {
      try { payload = bodyText ? JSON.parse(bodyText) : {}; } catch (e) {
        devConsoleAppend('API › ' + method + ' ' + path, '错误：请求体不是合法 JSON：' + e.message);
        return;
      }
    }
    const label = 'API › ' + method + ' ' + path;
    try {
      const res = await fetch(path, {
        method: method,
        headers: authHeaders(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        body: method === 'POST' ? JSON.stringify(payload) : undefined,
      });
      const raw = await res.text();
      let pretty = raw;
      try { pretty = JSON.stringify(JSON.parse(raw), null, 2); } catch (e) { /* 保留原文 */ }
      devConsoleAppend(label, 'HTTP ' + res.status + (res.ok ? ' OK' : ' ERROR') + '\n' + pretty);
    } catch (e) {
      devConsoleAppend(label, '请求失败：' + ((e && e.message) || e));
    }
  }

  function bindDevPane(pane) {
    const q = function (sel) { return pane.querySelector(sel); };
    DEV.els = {
      configJson: q('#dev-config-json'),
      configStatus: q('#dev-config-status'),
      configReload: q('#dev-config-reload'),
      configFormat: q('#dev-config-format'),
      configSave: q('#dev-config-save'),
      configCopy: q('#dev-config-copy'),
      diagBody: q('#dev-diag-body'),
      obsBody: q('#dev-obs-body'),
      diagRefresh: q('#dev-diag-refresh'),
      diagExport: q('#dev-diag-export'),
      openData: q('#dev-open-data'),
      reconnectSse: q('#dev-reconnect-sse'),
      reload: q('#dev-reload'),
      flagsList: q('#dev-flags-list'),
      flagNew: q('#dev-flag-new'),
      flagAdd: q('#dev-flag-add'),
      consoleKind: q('#dev-console-kind'),
      consoleRun: q('#dev-console-run'),
      consoleClear: q('#dev-console-clear'),
      consoleJs: q('#dev-console-js'),
      consoleApi: q('#dev-console-api'),
      consoleInput: q('#dev-console-input'),
      consoleOut: q('#dev-console-out'),
      apiMethod: q('#dev-api-method'),
      apiPath: q('#dev-api-path'),
      apiBody: q('#dev-api-body'),
      relock: q('#dev-relock'),
    };
    const el = DEV.els;
    if (el.configReload) el.configReload.addEventListener('click', loadDevConfig);
    if (el.configFormat) el.configFormat.addEventListener('click', formatDevConfig);
    if (el.configSave) el.configSave.addEventListener('click', saveDevConfig);
    if (el.configCopy) el.configCopy.addEventListener('click', function () {
      if (!el.configJson) return;
      if (typeof copyTextNotice === 'function') copyTextNotice(el.configJson.value, { okMsg: '配置已复制' });
    });
    if (el.diagRefresh) el.diagRefresh.addEventListener('click', loadDevDiag);
    if (el.diagExport) el.diagExport.addEventListener('click', async function () {
      if (typeof exportDiagnostics === 'function') { await exportDiagnostics(); return; }
      toast('当前环境无法导出诊断包', 'error');
    });
    if (el.openData) el.openData.addEventListener('click', function () {
      if (typeof openDataDir === 'function') openDataDir();
    });
    if (el.reconnectSse) el.reconnectSse.addEventListener('click', function () {
      if (typeof startEvents === 'function') {
        startEvents();
        toast('已重新连接事件推送', 'success');
      } else {
        toast('事件推送入口不可用', 'error');
      }
    });
    if (el.reload) el.reload.addEventListener('click', async function () {
      let ok = false;
      if (typeof appConfirm === 'function') {
        ok = await appConfirm('重新加载界面？未保存的设置改动会丢失。', { okText: '重新加载' });
      } else {
        ok = window.confirm('重新加载界面？未保存的设置改动会丢失。');
      }
      if (ok) location.reload();
    });
    if (el.flagAdd) el.flagAdd.addEventListener('click', addDevFlag);
    if (el.flagNew) el.flagNew.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); addDevFlag(); }
    });
    if (el.consoleKind) el.consoleKind.addEventListener('change', function () {
      const api = el.consoleKind.value === 'api';
      if (el.consoleJs) el.consoleJs.classList.toggle('hidden', api);
      if (el.consoleApi) el.consoleApi.classList.toggle('hidden', !api);
    });
    if (el.consoleRun) el.consoleRun.addEventListener('click', function () {
      if (el.consoleKind && el.consoleKind.value === 'api') runDevApi();
      else runDevJs();
    });
    if (el.consoleClear) el.consoleClear.addEventListener('click', function () {
      DEV.consoleEntries = [];
      renderDevConsole();
    });
    if (el.consoleInput) el.consoleInput.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runDevJs(); }
    });
    if (el.apiPath) el.apiPath.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runDevApi(); }
    });
    const quick = {
      state: '({ mode: state.uiMode, session: state.sessions.current, sessions: (state.sessions.sessions || []).length, pending: state.pending || {} })',
      notify: 'notifyCfg()',
      obs: '(window.__gmStreamObs || []).slice(-5)',
    };
    pane.querySelectorAll('[data-dev-quick]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const code = quick[btn.dataset.devQuick] || '';
        if (el.consoleKind && el.consoleKind.value !== 'js') {
          el.consoleKind.value = 'js';
          el.consoleKind.dispatchEvent(new Event('change'));
        }
        if (el.consoleInput) el.consoleInput.value = code;
        runDevJs();
      });
    });
    if (el.relock) el.relock.addEventListener('click', relockDevMode);
  }

  /* ---------------- 全局对象 / 解锁 / 上锁 ---------------- */
  function installDevGlobals() {
    window.gmDevOnPageShow = function () {
      if (!isDevUnlocked()) return;
      if (DEV.skipShow) { DEV.skipShow = false; return; }
      ensureDevPane();
      renderDevFlags();
      loadDevConfig();
      loadDevDiag();
    };
    window.gmDev = {
      isUnlocked: function () { return isDevUnlocked(); },
      open: function () {
        if (!isDevUnlocked()) return false;
        if (typeof openModal === 'function') openModal({ tab: 'dev' });
        return true;
      },
      flag: function (name, def) { return devFlagValue(name, def); },
      setFlag: function (name, val) { if (!isDevUnlocked()) return false; devSetFlag(name, val); return true; },
      apiLogs: function () { return DEV.apiLogs.slice(-100); },
      eval: function (code) { return devEval(String(code)); },
    };
  }
  function removeDevGlobals() {
    try { delete window.gmDev; } catch (e) { window.gmDev = undefined; }
    try { delete window.gmDevOnPageShow; } catch (e) { window.gmDevOnPageShow = undefined; }
  }
  function unlockDevMode(navigate) {
    devSet(DEV_LS_KEY, '1');
    registerDevPage();
    installDevGlobals();
    applyDevEffects();
    if (navigate && typeof openModal === 'function') openModal({ tab: 'dev' });
    toast('开发者模式已开启', 'success');
  }
  async function relockDevMode() {
    let ok = false;
    if (typeof appConfirm === 'function') {
      ok = await appConfirm('隐藏「开发者」入口并退出开发者模式？实验开关会立即停用，再次连点版本号 7 次可重新解锁。',
        { okText: '隐藏并退出', danger: true });
    } else {
      ok = window.confirm('隐藏并退出开发者模式？');
    }
    if (!ok) return;
    devDel(DEV_LS_KEY);
    if (typeof setSettingsTab === 'function' && typeof settingsCurrentTab !== 'undefined' && settingsCurrentTab === 'dev') {
      setSettingsTab('data');
    }
    removeDevGlobals();
    applyDevEffects();
    unregisterDevPage();
    if (typeof buildSettingsSearchIndex === 'function') buildSettingsSearchIndex();
    if (typeof applySettingsMeta === 'function') applySettingsMeta();
    toast('已隐藏开发者入口', 'success');
  }

  /* ---------------- 隐藏入口：连点版本号 7 次 ---------------- */
  function devTapVersion() {
    const now = Date.now();
    if (now - DEV.tapAt > DEV_TAP_RESET_MS) DEV.taps = 0;
    DEV.tapAt = now;
    DEV.taps += 1;
    clearTimeout(DEV.tapTimer);
    DEV.tapTimer = setTimeout(function () { DEV.taps = 0; }, DEV_TAP_RESET_MS);
    if (DEV.taps >= DEV_TAP_NEED) {
      DEV.taps = 0;
      clearTimeout(DEV.tapTimer);
      unlockDevMode(true);
      return;
    }
    if (DEV.taps >= 4) toast('再点 ' + (DEV_TAP_NEED - DEV.taps) + ' 次解锁隐藏设置');
  }
  document.addEventListener('click', function (e) {
    if (isDevUnlocked()) return;
    const row = e.target && e.target.closest ? e.target.closest('#appinfo-body .appinfo-row') : null;
    if (!row) return;
    const label = row.querySelector('span');
    if (!label || label.textContent.trim() !== '版本') return;
    devTapVersion();
  }, true);

  /* ---------------- 启动 ---------------- */
  if (isDevUnlocked()) {
    registerDevPage();
    installDevGlobals();
  }
  applyDevEffects();
})();
