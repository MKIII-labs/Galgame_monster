// 只把「窗口控制」这几件事暴露给页面；页面拿不到 Node 能力。
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('gmWin', {
  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  isMaximized: () => ipcRenderer.invoke('win:is-maximized'),
  close: () => ipcRenderer.send('win:close'),
  focus: () => ipcRenderer.send('win:focus'),
  // 阅读器沉浸模式：真正进入系统全屏（隐藏任务栏），并回推状态
  setFullScreen: (v) => ipcRenderer.send('win:set-fullscreen', !!v),
  onFullScreen: (fn) => {
    if (typeof fn !== 'function') return;
    ipcRenderer.on('win:fullscreen', (_e, v) => {
      try { fn(!!v); } catch (err) { /* 页面异常不影响壳 */ }
    });
  },
  // 系统通知走主进程创建：点击事件可靠，且能在点击时还原 / 聚焦窗口
  notify: (payload) => ipcRenderer.send('notify:show', payload || {}),
  onNotifyClick: (fn) => {
    if (typeof fn !== 'function') return;
    ipcRenderer.on('notify:click', (_e, payload) => {
      try { fn(payload || {}); } catch (err) { /* 页面异常不影响壳 */ }
    });
  },
  onMaximized: (fn) => {
    if (typeof fn !== 'function') return;
    ipcRenderer.on('win:maximized', (_e, v) => {
      try { fn(!!v); } catch (err) { /* 页面自己的异常不影响壳 */ }
    });
  },
  // 从文件树拖出真实文件：必须在 dragstart 里同步调用（页面先 preventDefault 再发这条 IPC）
  startDrag: (payload) => ipcRenderer.send('file:start-drag', payload || {}),
  // drop 事件里 Files 对象拿不到磁盘路径；用 webUtils 换成绝对路径（主进程不参与）
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || ''; } catch (err) { return ''; }
  },
  // 导出文件：主进程弹保存框并直接写盘（不把大文件先读进渲染进程内存）
  saveUrl: (payload) => ipcRenderer.invoke('file:save-url', payload || {}),
  onSaveProgress: (fn) => {
    if (typeof fn !== 'function') return () => {};
    const h = (_e, p) => {
      try { fn(p || {}); } catch (err) { /* 页面自己的异常不影响壳 */ }
    };
    ipcRenderer.on('file:save-progress', h);
    return () => ipcRenderer.removeListener('file:save-progress', h);
  },
});

// 内置浏览器：面板矩形 / 导航 / 标签 / 视口。视图本身在主进程，页面只传坐标。
contextBridge.exposeInMainWorld('gmBrowser', {
  // 面板矩形（CSS 像素；主进程按当前缩放换算成窗口坐标）
  setPanel: (rect) => ipcRenderer.send('browser:panel', rect || {}),
  navigate: (url) => ipcRenderer.send('browser:navigate', { url: String(url || '') }),
  newTab: (url) => ipcRenderer.send('browser:new-tab', { url: String(url || '') }),
  selectTab: (id) => ipcRenderer.send('browser:select-tab', String(id || '')),
  closeTab: (id) => ipcRenderer.send('browser:close-tab', String(id || '')),
  nav: (action) => ipcRenderer.send('browser:nav', String(action || '')),
  viewport: (opts) => ipcRenderer.send('browser:viewport', opts || {}),
  pick: (on) => ipcRenderer.send('browser:pick', !!on),
  clearLogs: () => ipcRenderer.send('browser:clear-logs'),
  closeAllTabs: () => ipcRenderer.send('browser:close-all'),
  state: () => ipcRenderer.invoke('browser:state'),
  onState: (fn) => {
    if (typeof fn !== 'function') return () => {};
    const h = (_e, s) => {
      try { fn(s || {}); } catch (err) { /* 页面自己的异常不影响壳 */ }
    };
    ipcRenderer.on('browser:state', h);
    return () => ipcRenderer.removeListener('browser:state', h);
  },
  onLog: (fn) => {
    if (typeof fn !== 'function') return () => {};
    const h = (_e, d) => {
      try { fn(d || {}); } catch (err) { /* 页面自己的异常不影响壳 */ }
    };
    ipcRenderer.on('browser:log', h);
    return () => ipcRenderer.removeListener('browser:log', h);
  },
  onPick: (fn) => {
    if (typeof fn !== 'function') return () => {};
    const h = (_e, d) => {
      try { fn(d || {}); } catch (err) { /* 页面自己的异常不影响壳 */ }
    };
    ipcRenderer.on('browser:pick', h);
    return () => ipcRenderer.removeListener('browser:pick', h);
  },
  // AI 侧打开页面时，主进程通知外壳把面板展开
  onReveal: (fn) => {
    if (typeof fn !== 'function') return () => {};
    const h = () => {
      try { fn(); } catch (err) { /* 页面自己的异常不影响壳 */ }
    };
    ipcRenderer.on('browser:reveal', h);
    return () => ipcRenderer.removeListener('browser:reveal', h);
  },
});
