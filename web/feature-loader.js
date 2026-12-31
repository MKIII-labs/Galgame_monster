/* ============================================================
   按需加载：大厅模块 / 工作台 / 插件市场 / 阅读器 / 轨道回放等
   ------------------------------------------------------------
   这些组的脚本与样式只在首次进入对应工作区 / 打开对应面板时才下载与执行，
   避免首屏解析约 2 MB 的业务代码与样式。分组内的脚本按顺序执行，且只加载一次；
   `.css` 条目通过 <link> 并行加载（与组内脚本一起 resolve）。
   ============================================================ */
'use strict';
window.gmLoadGroup = (function () {
  const GROUPS = {
    hall: ['/static/css/hall.css', '/static/css/hall-stock.css', '/static/css/hall-math.css',
      '/static/css/hall-interview.css', '/static/hall.js', '/static/hall-geo.js', '/static/hall-stock.js', '/static/hall-math.js',
      '/static/hall-math-archive.js', '/static/hall-math-exam.js', '/static/hall-interview.js', ], work: [
      '/static/css/work.css', '/static/work/core.js', '/static/work/events.js', '/static/work/tasks.js',
      '/static/work/artifacts.js', '/static/work/workflows.js', '/static/work/backup.js', '/static/work/views.js',
      '/static/work/stats.js', '/static/work/focus.js', '/static/work/templates.js', '/static/work/misc.js',
      '/static/work/ai.js', ], plugins: ['/static/css/hall-plugins.css', '/static/hall-plugins.js'], xterm: [
      '/static/vendor/xterm/xterm.css', '/static/vendor/xterm/xterm.js', '/static/vendor/xterm/addon-fit.js', ], reader: [
      '/static/css/reader.css', '/static/transpage.js', '/static/reader/state.js', '/static/reader/zoom.js',
      '/static/reader/find.js', '/static/reader/thumbs.js', '/static/reader/glossary.js', '/static/reader/export.js',
      '/static/reader.js', ], trajectory: ['/static/css/trajectory.css', '/static/trajectory.js'], 'notes-css': [
      '/static/css/notes.css', '/static/css/notes-graph.css', '/static/notes-diff.js', '/static/notes-blocks.js',
      '/static/notes-graph.js', ],
    // UX-01 首屏减重：笔记库 / 知识库 / 设置核心 / IDE 与审阅中心按需加载。
    // review 先于 ide 加载（ide 依赖 ide-kernel 的 GMIDE 与审阅中心）；
    // Solo 下也会在空闲与发送前预取 review，保证 AI 改文件的审阅 / 撤销可用。
    review: ['/static/ide-kernel.js', '/static/ide-review-store.js', '/static/ide-diff-viewer.js',
      '/static/ide-review.js', ],
    ide: ['/static/vendor/seti/seti-map.js', '/static/ide-probe.js', '/static/ide-tasks.js', '/static/ide-diff.js',
      '/static/ide-core.js', '/static/git.js', '/static/ide-workspace.js', '/static/ide-preview.js', '/static/ide-tree.js',
      '/static/ide-search.js', '/static/ide-tabs.js', '/static/ide-layout.js', '/static/ide-palette.js',
      '/static/ide-term.js', '/static/ide-panels.js', ], notes: ['/static/notes.js'], knowledge: ['/static/knowledge.js'],
    settings: ['/static/settings/usage.js', '/static/settings/search.js', '/static/settings/dirty.js',
      '/static/settings/data.js', '/static/hk-doc.js', '/static/settings/mobile.js', ], 'settings-panes': [
      '/static/css/remind.css', '/static/css/skills.css', '/static/settings/registry.js', '/static/settings/panes-model.js',
      '/static/settings/help.js', '/static/settings/draft.js', '/static/settings/activity.js',
      '/static/settings/observe.js', '/static/settings/history.js', '/static/settings/preview.js', '/static/settings/panes-agent.js',
      '/static/settings/panes-infra.js', '/static/skills.js', '/static/agents.js', '/static/observe.js', ], share: ['/static/share.js'],
  };
  // 分组依赖：先加载依赖组，再执行本组脚本（避免同一脚本在多个组里重复执行）
  const DEPS = { ide: ['review'] };
  // 加载完成钩子：某些组的模块只定义了绑定函数，需要在这里补一次入口绑定
  const HOOKS = { knowledge: 'bindKbEvents', notes: 'bindNotesEvents', settings: 'gmBindSettingsRuntime', hall: 'initHall' };
  const cache = {};
  // 服务端注入的按需资源版本表（window.__GM_ASSET_V）：拼上 ?v= 才能命中不可变长缓存
  function withVer(src) {
    if (typeof window.__gmAssetUrl === 'function') return window.__gmAssetUrl(src);
    if (src.indexOf('/static/') !== 0) return src;
    const map = window.__GM_ASSET_V;
    const v = map && map[src];
    if (!v) return src;
    return src + (src.indexOf('?') >= 0 ? '&' : '?') + 'v=' + encodeURIComponent(v);
  }
  function loadOne(src) {
    const url = withVer(src);
    if (/\.css(\?|$)/.test(src)) {
      return new Promise((resolve, reject) => {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = url;
        link.onload = () => resolve();
        link.onerror = () => reject(new Error('样式加载失败：' + src));
        document.head.appendChild(link);
      });
    }
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url;
      s.async = false;                 // 动态插入时保持组内顺序
      // 这些脚本里有 UMD 库（xterm 等）：Monaco 的 AMD loader 已经在跑时，
      // 它们会被当成匿名 AMD 模块，既挂不上 window 也会污染 loader（分词器加载失败 → 代码全白）。
      const guard = window.__gmAmdGuard;
      if (guard) guard.enter();
      const done = (ok) => {
        if (guard) guard.leave();
        if (ok) resolve();
        else reject(new Error('脚本加载失败：' + src));
      };
      s.onload = () => done(true);
      s.onerror = () => done(false);
      document.body.appendChild(s);
    });
  }
  return function loadGroup(kind) {
    if (cache[kind]) return cache[kind];
    const list = GROUPS[kind] || [];
    const deps = DEPS[kind] || [];
    const depP = deps.length ? Promise.all(deps.map((d) => loadGroup(d))).then(() => undefined) : Promise.resolve();
    // 并发下载、按注册顺序执行（async=false 保证组内顺序），避免一串串行往返
    cache[kind] = depP.then(() => Promise.all(list.map(loadOne))).then(() => {
      const hook = HOOKS[kind];
      if (hook && typeof window[hook] === 'function') {
        try { window[hook](); } catch (e) { console.warn('[按需加载] 钩子失败：' + hook, e); }
      }
    });
    // 加载失败时清掉缓存，允许下次重试
    cache[kind] = cache[kind].catch((e) => { delete cache[kind]; throw e; });
    return cache[kind];
  };
})();
