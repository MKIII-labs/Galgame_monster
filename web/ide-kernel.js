'use strict';
/* ============================================================
   IDE 内核（GMIDE）— M1
   ------------------------------------------------------------
   无构建链下的最小基础设施，供后续从 ide-core.js 逐步迁移的模块使用：
     - store    极简可订阅状态
     - commands 命令注册表（title / key / run / when）
     - dom      安全 DOM 构造与轻量事件委托
     - storage  localStorage JSON / 字符串读写（try/catch 包围）
     - api      对全局 api() 的统一包装（失败归一为 { ok:false, error }）
   旧入口（ideInitOnce / ideOpenFile / idePalette* 等）留在原处或兼容门面，
   本文件不改变任何既有行为。
   ============================================================ */
(function () {
  if (window.GMIDE && window.GMIDE.__kernel) return;
  const GMIDE = window.GMIDE = window.GMIDE || {};
  GMIDE.__kernel = true;
  GMIDE.version = '0.1.0';

  /* ---------- 极简 store ---------- */
  function createStore(initial) {
    let current = Object.assign({}, initial || {});
    const subs = new Set();
    return {
      get: function () { return current; },
      patch: function (patch) {
        const prev = current;
        current = Object.assign({}, current, patch || {});
        subs.forEach(function (fn) {
          try { fn(current, prev); } catch (e) { /* 单个订阅失败不影响其它订阅者 */ }
        });
        return current;
      },
      subscribe: function (fn) {
        if (typeof fn !== 'function') return function () {};
        subs.add(fn);
        return function () { subs.delete(fn); };
      },
    };
  }

  /* ---------- 命令注册表 ---------- */
  const commandMap = new Map();
  const MRU_KEY = 'gm.ide.cmdMru';
  function mruList() {
    const v = storage.readJson(MRU_KEY, []);
    return Array.isArray(v) ? v : [];
  }
  function noteMru(idOrTitle) {
    const key = String(idOrTitle || '');
    if (!key) return;
    const cmd = commandMap.get(key) || Array.from(commandMap.values()).find((c) => c.title === key);
    const title = cmd ? cmd.title : key;
    const list = mruList().filter((x) => x !== title);
    list.unshift(title);
    storage.writeJson(MRU_KEY, list.slice(0, 12));
  }
  function normalizeCommand(def) {
    if (!def || typeof def !== 'object') throw new TypeError('命令定义必须是对象');
    const title = String(def.title || '').trim();
    if (!title) throw new TypeError('命令缺少 title');
    if (typeof def.run !== 'function') throw new TypeError('命令缺少 run 函数：' + title);
    const id = String(def.id || title);
    return {
      id: id,
      title: title,
      key: def.key ? String(def.key) : '',
      hk: def.hk ? String(def.hk) : '',
      category: def.category ? String(def.category) : '',
      reason: def.reason ? String(def.reason) : '',
      when: typeof def.when === 'function' ? def.when : null,
      run: def.run,
    };
  }
  /* 命令可用性：when 返回 false / 字符串原因 = 不可执行；异常也归一为不可用。
     返回 { enabled, reason }，供命令面板展示「先打开文件 / 先启动调试」等原因。 */
  function resolveCommand(cmdOrId) {
    const cmd = typeof cmdOrId === 'string' ? commandMap.get(cmdOrId) : cmdOrId;
    if (!cmd || typeof cmd !== 'object') return { enabled: false, reason: '命令不存在' };
    if (typeof cmd.when !== 'function') return { enabled: true, reason: '' };
    try {
      const v = cmd.when();
      if (v === false || v == null) return { enabled: false, reason: cmd.reason || '当前不可用' };
      if (typeof v === 'string') return v ? { enabled: false, reason: v } : { enabled: true, reason: '' };
      return v ? { enabled: true, reason: '' } : { enabled: false, reason: cmd.reason || '当前不可用' };
    } catch (e) {
      return { enabled: false, reason: cmd.reason || '当前不可用' };
    }
  }
  const commands = {
    register: function (def) {
      const cmd = normalizeCommand(def);
      commandMap.set(cmd.id, cmd);
      return cmd;
    },
    registerAll: function (list) {
      (Array.isArray(list) ? list : []).forEach(function (def) { commands.register(def); });
      return commandMap.size;
    },
    get: function (id) { return commandMap.get(String(id)) || null; },
    all: function () { return Array.from(commandMap.values()); },
    size: function () { return commandMap.size; },
    resolve: resolveCommand,
    mruList: mruList,
    noteMru: noteMru,
    getByHk: function (hkId) {
      if (!hkId) return null;
      return Array.from(commandMap.values()).find(function (c) { return c.hk === String(hkId); }) || null;
    },
    run: function (id, ctx) {
      const cmd = commandMap.get(String(id));
      if (!cmd) return false;
      if (!resolveCommand(cmd).enabled) return false;
      noteMru(cmd.id);
      if (GMIDE.probe) GMIDE.probe.mark('cmd.run', { id: cmd.id, title: cmd.title, source: 'run' });
      cmd.run(ctx);
      return true;
    },
    runByHk: function (hkId, ctx) {
      const cmd = commands.getByHk(hkId);
      if (!cmd) return { found: false, ran: false };
      const av = resolveCommand(cmd);
      if (!av.enabled) return { found: true, ran: false, reason: av.reason, command: cmd };
      noteMru(cmd.id);
      if (GMIDE.probe) GMIDE.probe.mark('cmd.run', { id: cmd.id, title: cmd.title, source: 'hk' });
      cmd.run(ctx);
      return { found: true, ran: true, command: cmd };
    },
    runAndNotify: function (id, ctx) {
      const cmd = commandMap.get(String(id));
      if (!cmd) {
        if (typeof toast === 'function') toast('命令不存在：' + id, 'error');
        return false;
      }
      const av = resolveCommand(cmd);
      if (!av.enabled) {
        if (typeof toast === 'function') toast('不可用：' + (av.reason || '当前不可用'));
        return false;
      }
      noteMru(cmd.id);
      if (GMIDE.probe) GMIDE.probe.mark('cmd.run', { id: cmd.id, title: cmd.title, source: 'notify' });
      cmd.run(ctx);
      return true;
    },
  };

  /* ---------- 安全 DOM 工具（不拼接 HTML，文本统一走 textContent） ---------- */
  function appendChild(node, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) { child.forEach(function (x) { appendChild(node, x); }); return; }
    node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs && typeof attrs === 'object') {
      Object.keys(attrs).forEach(function (k) {
        const v = attrs[k];
        if (v == null || v === false) return;
        if (k === 'class') node.className = String(v);
        else if (k === 'text') node.textContent = String(v);
        else if (k === 'dataset') Object.keys(v).forEach(function (dk) { node.dataset[dk] = String(v[dk]); });
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, v === true ? '' : String(v));
      });
    }
    appendChild(node, children);
    return node;
  }
  function clear(node) {
    if (node) while (node.firstChild) node.removeChild(node.firstChild);
  }
  function setText(node, text) {
    if (node) node.textContent = text == null ? '' : String(text);
  }
  const dom = { el: el, clear: clear, setText: setText };

  /* ---------- 本地存储 ---------- */
  const storage = {
    readJson: function (key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch (e) { return fallback; }
    },
    writeJson: function (key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
    },
    readString: function (key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw == null ? fallback : raw;
      } catch (e) { return fallback; }
    },
    writeString: function (key, value) {
      try { localStorage.setItem(key, String(value)); return true; } catch (e) { return false; }
    },
  };

  /* ---------- API 包装：异常 / 拒绝统一为 { ok:false, error } ---------- */
  function apiCall(path, body, opts) {
    if (typeof api !== 'function') return Promise.resolve({ ok: false, error: 'API 不可用' });
    let ret;
    try { ret = api(path, body, opts); }
    catch (e) { return Promise.resolve({ ok: false, error: String((e && e.message) || e) }); }
    return Promise.resolve(ret).catch(function (e) {
      return { ok: false, error: String((e && e.message) || e) };
    });
  }

  GMIDE.createStore = createStore;
  GMIDE.store = createStore({});
  GMIDE.commands = commands;
  GMIDE.dom = dom;
  GMIDE.storage = storage;
  GMIDE.api = apiCall;
  GMIDE.env = function () {
    return { ua: typeof navigator !== 'undefined' ? navigator.userAgent : '' };
  };
})();
