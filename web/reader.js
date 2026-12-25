// -*- coding: utf-8 -*-
/* 沉浸式 PDF 阅读器：原页（pdf.js）/ 译页（按原页版式覆盖）/ 版式对照。
 *
 * 不放进 Monaco：PDF 是二进制，编辑器打不开；这里用全屏覆盖层。
 * 纯文本阅读流只保留给 Word / PPT（没有原页图像）和「纯原文视图」。
 * 翻译走 /api/reader/*，逐段 SSE 回填，结果落服务端缓存。
 */
(function () {
  'use strict';

  /* 模块划分：state.js 持共享偏好与实例状态工厂；zoom / find / thumbs / glossary / export
     各自文件按实例工厂创建。Phase 4B2b：每个 IDE 分组拥有独立 Reader 实例（DOM + 状态）。 */
  var RDR = window.RDReader;
  if (!RDR) return;

  RDR.createInstance = function (gid) {
  gid = gid === 'right' ? 'right' : 'left';
  var st = RDR.createState(null, gid);
  var RD = st.rd;
  var prefs = RDR.prefs;
  var sel = st.sel;
  var FIND = st.find;
  var THUMB = st.thumb;
  var RENDER = st.render;
  var TRENDER = st.transRender;
  var sessionId = RDR.sessionId;
  var rdAuthHeaders = RDR.rdAuthHeaders;
  var instRoot = null;       // 当前实例的 .rd-root（懒创建）
  var barEl = null;          // 当前实例的 .rd-bar（可能被 ideSyncSurface 搬进 tabsbar）
  var hooks = {};
  var OPEN_SEQ = 0;          // open() 请求序号：快速切换 / OCR 重开 / 关闭时丢弃过期响应

  function pageSize(n) { return RDR.pageSize(n, RD); }
  function applyPrefs() { if (instRoot) RDR.applyPrefs(instRoot, RD); }
  function savePrefs() { RDR.savePrefs(); }
  function bumpText(delta) {
    prefs.fs = Math.max(13, Math.min(24, prefs.fs + delta));
    RDR.savePrefs();
    if (window.Reader && typeof window.Reader.applyPrefs === 'function') window.Reader.applyPrefs();
    else applyPrefs();
  }
  function callHook(name, a, b, c) {
    var fn = hooks[name];
    return typeof fn === 'function' ? fn(a, b, c) : undefined;
  }

  /* 实例作用域查询：默认查本实例 root；找不到时回退到本实例的 .rd-bar（顶栏可能已搬进 tabsbar）。 */
  function $(q, r) {
    var sc = r || instRoot;
    if (!sc) return null;
    var el = sc.querySelector(q);
    if (el || r) return el;
    return barEl && barEl !== sc && barEl.querySelector ? barEl.querySelector(q) : null;
  }
  function rdQ(q, r) {
    var sc = r || instRoot;
    if (!sc) return null;
    return sc.querySelector(q) || (barEl && barEl !== sc && barEl.querySelector ? barEl.querySelector(q) : null);
  }
  function rdQA(q, r) {
    var sc = r || instRoot;
    if (!sc) return [];
    var list = Array.prototype.slice.call(sc.querySelectorAll(q));
    if (barEl && !sc.contains(barEl)) {
      list = list.concat(Array.prototype.slice.call(barEl.querySelectorAll(q)));
    }
    return list;
  }

  // 子模块回调核心渲染 / 导航函数（函数声明提升，加载完成即可用）
  hooks.rerenderVisible = rerenderVisible;
  hooks.rerenderTransVisible = rerenderTransVisible;
  hooks.showNav = showNav;
  hooks.clearLive = clearLive;
  hooks.goPage = goPage;
  hooks.liveFromBlock = liveFromBlock;
  hooks.updateStat = updateStat;

  var zoomMod = RDR.makeZoom({
    rd: RD, render: RENDER, transRender: TRENDER, prefs: prefs,
    $: $, callHook: callHook, pageSize: pageSize, savePrefs: savePrefs, applyPrefs: applyPrefs,
  });
  var hideZoomMenu = zoomMod.hideZoomMenu;
  var clampZoom = zoomMod.clampZoom;
  var ACTUAL_SCALE = zoomMod.ACTUAL_SCALE;
  var pageCssWidthOf = zoomMod.pageCssWidthOf;
  var currentScale = zoomMod.currentScale;
  var fitZoom = zoomMod.fitZoom;
  var applyLayerScale = zoomMod.applyLayerScale;
  var applyPageBoxes = zoomMod.applyPageBoxes;
  var captureZoomAnchor = zoomMod.captureZoomAnchor;
  var restoreAnchors = zoomMod.restoreAnchors;
  var syncZoomToLayout = zoomMod.syncZoomToLayout;
  var setZoom = zoomMod.setZoom;
  var setZoomMode = zoomMod.setZoomMode;
  var zoomStep = zoomMod.zoomStep;
  var findMod = RDR.makeFind({ rd: RD, find: FIND, $: $, callHook: callHook, sessionId: sessionId });
  var toggleFind = findMod.toggleFind;
  var findSchedule = findMod.findSchedule;
  var findStep = findMod.findStep;
  var thumbsMod = RDR.makeThumbs({ rd: RD, thumb: THUMB, $: $, callHook: callHook, pageSize: pageSize });
  var toggleThumbs = thumbsMod.toggleThumbs;
  var buildThumbs = thumbsMod.buildThumbs;
  var markThumbActive = thumbsMod.markThumbActive;
  var glossaryMod = RDR.makeGlossary({ rd: RD, root: function () { return instRoot; }, $: $, toast: RDR.toast, apiCall: RDR.apiCall, sessionId: sessionId });
  var loadGlossary = glossaryMod.loadGlossary;
  var saveGlossary = glossaryMod.saveGlossary;
  var regenGlossary = glossaryMod.regenGlossary;
  var exportMod = RDR.makeExport({ rd: RD, root: function () { return instRoot; }, $: $, toast: RDR.toast, apiCall: RDR.apiCall, callHook: callHook, sessionId: sessionId });
  var exportDoc = exportMod.exportDoc;

  /* 文本归一化：去掉空白 / 零宽 / 软连字符并转小写。
     左右两栏、查找、联动全部用同一套规则，避免「连字符 / 换行」导致匹配失败。 */
  function normStr(s) {
    return String(s == null ? '' : s)
      .replace(/[\s\u200b-\u200d\ufeff\u00ad]+/g, '')
      .toLowerCase();
  }

  /* ------------------------------------------------------------ 外壳 */

  function ensureRoot() {
    if (instRoot) return instRoot;
    var root = document.createElement('div');
    instRoot = root;
    root.id = gid === 'left' ? 'rd-root' : 'rd-root-' + String(gid).replace(/[^a-zA-Z0-9_-]/g, '');
    root.dataset.rdGid = gid;
    root.className = 'rd-root rd-ws hidden';
    // 可聚焦：停靠到 IDE 编辑区后，只有焦点在阅读器里时才接管方向键 / 空格。
    root.tabIndex = -1;
    root.innerHTML =
      '<div class="rd-bar"><button class="rd-icon" data-act="back" title="关闭阅读器（Esc）">←</button><div class="rd-meta"><div class="rd-name"></div>' +
          '<div class="rd-sub"><span class="rd-stat"></span></div></div><div class="rd-pagegroup" title="页码：输入后回车（Ctrl+G 聚焦）">' +
          '<button class="rd-pgbtn" data-act="prev" title="上一页（←）">‹</button>' +
          '<span class="rd-pagewrap"><input class="rd-pageinput" inputmode="numeric" value="1" aria-label="页码" title="页码：输入后回车（Ctrl+G 聚焦）"><span class="rd-pagetotal">/ 1</span></span>' +
          '<button class="rd-pgbtn" data-act="next" title="下一页（→）">›</button></div><div class="rd-modes" title="阅读视图"><button data-mode="pdf" title="只看 PDF 原页（Alt+0）">原页</button>' +
          '<button data-mode="page" title="按原页版式显示译文（Alt+2）">译页</button></div><div class="rd-zoomgroup" title="缩放"><button class="rd-zbtn" data-zoom="-1" title="缩小（-）">−</button>' +
          '<button class="rd-zval" data-zoom="menu" title="缩放与适配"><span class="rd-zlabel">100%</span><i class="rd-zcaret">▾</i></button>' +
          '<button class="rd-zbtn" data-zoom="1" title="放大（+）">+</button><div class="rd-zoommenu hidden"><button data-zm="width"><span>适合宽度</span><em>页宽</em></button>' +
            '<button data-zm="page"><span>适合页面</span><em>页高</em></button><button data-zm="actual"><span>实际大小</span><em>100%</em></button><div class="rd-more-sep"></div>' +
            '<div class="rd-zoom-presets"><button data-zset="0.5">50%</button><button data-zset="0.75">75%</button><button data-zset="1">100%</button>' +
              '<button data-zset="1.25">125%</button><button data-zset="1.5">150%</button><button data-zset="2">200%</button><button data-zset="3">300%</button></div>' +
            '<div class="rd-zoom-custom"><input class="rd-zoominput" type="text" inputmode="decimal" autocomplete="off" aria-label="自定义缩放百分比" title="输入缩放比例（%）后回车，25–500">' +
              '<span class="rd-zoomunit">%</span><button class="rd-zoomapply" type="button">应用</button></div></div></div><div class="rd-actions">' +
          '<button class="rd-btn rd-trans" data-act="page" title="翻译当前页">译本页</button><span class="rd-div"></span>' +
          '<button class="rd-icon" data-act="nav" title="收起目录 / 导航">☰</button><button class="rd-icon" data-act="find" title="全文查找（Ctrl+F）">⌕</button>' +
          '<button class="rd-icon" data-act="settings" title="阅读设置">Aa</button><button class="rd-icon" data-act="more" title="更多">⋯</button></div></div>' +
      '<div class="rd-more hidden"><button data-act="all"><span>翻译全文</span><em>整篇</em></button><button data-act="notes"><span>笔记</span><em>停靠右侧</em></button>' +
        '<button data-act="ocr" class="hidden"><span>识别扫描页</span><em>OCR</em></button><div class="rd-more-sep"></div><button data-act="full"><span>全屏阅读</span><em>⤢</em></button>' +
        '<button data-act="meta"><span>文献信息</span><em>ⓘ</em></button><button data-act="anno-export"><span>导出批注</span><em>↓</em></button>' +
        '<button data-mode="orig"><span>纯原文视图</span><em>Alt+1</em></button><button data-mode="page-dual"><span>版式对照</span><em>Alt+3</em></button></div>' +
      '<div class="rd-progress"><i></i></div><div class="rd-body"><aside class="rd-nav"><div class="rd-nav-head"><button data-nav="toc" class="on">目录</button>' +
            '<button data-nav="refs">文献<b class="rd-ref-n"></b></button><button data-nav="thumbs">页面</button><button data-nav="annos">批注<b class="rd-anno-n"></b></button>' +
            '<button data-nav="find">搜索</button></div><div class="rd-nav-body"><div class="rd-nav-panel rd-toc-wrap" data-nav-panel="toc"><div class="rd-toc"></div></div>' +
            '<div class="rd-nav-panel rd-refs hidden" data-nav-panel="refs"><div class="rd-ref-list"></div></div>' +
            '<div class="rd-nav-panel rd-thumbs hidden" data-nav-panel="thumbs"><div class="rd-thumbs-inner"></div></div>' +
            '<div class="rd-nav-panel rd-anno-drawer hidden" data-nav-panel="annos"><div class="rd-anno-drawer-head"><span>本文批注</span><span class="rd-anno-drawer-acts">' +
                  '<button class="rd-anno-meta" title="文献信息（标题 / 作者 / 年份 / DOI）">文献</button><button class="rd-anno-export" title="导出批注（Markdown）">导出</button></span></div>' +
              '<div class="rd-anno-drawer-filters"><button data-f="all" class="on">全部</button><button data-f="highlight">高亮</button><button data-f="qa">问答</button>' +
                '<button data-f="excerpt">摘录</button><button data-f="note">批注</button></div><div class="rd-anno-list"></div></div>' +
            '<div class="rd-nav-panel rd-find hidden" data-nav-panel="find"><div class="rd-find-top"><input class="rd-find-input" placeholder="在全文里查找…">' +
                '<span class="rd-find-stat"></span><button class="rd-find-prev" title="上一个（Shift+Enter）">↑</button><button class="rd-find-next" title="下一个（Enter）">↓</button></div>' +
              '<div class="rd-find-list"></div></div></div></aside><div class="rd-left"><div class="rd-pages"></div></div><div class="rd-split" title="拖动调整原页宽度"></div>' +
        '<div class="rd-right"><div class="rd-tpages hidden"></div><div class="rd-flow"></div><div class="rd-loading" role="status" aria-live="polite">正在解析 PDF…</div></div>' +
        '<aside class="rd-settings hidden"><div class="rd-set-head"><span>阅读设置</span><button class="rd-set-x" title="关闭">✕</button></div><div class="rd-set-scroll">' +
            '<div class="rd-set-group">阅读</div><div class="rd-set-row"><span>正文字号</span>' +
              '<button data-fs="-">A−</button><b class="rd-fs-val">16</b><button data-fs="+">A+</button></div><div class="rd-set-row"><span>行距</span>' +
              '<button data-lh="1.6">紧</button><button data-lh="1.85">中</button><button data-lh="2.1">松</button></div><div class="rd-set-row"><span>原页缩放</span>' +
              '<button data-pz="-">−</button><b class="rd-pz-val">100%</b><button data-pz="+">+</button></div><div class="rd-set-row"><span>缩放适配</span>' +
              '<button data-zm="width" class="on">页宽</button><button data-zm="page">页高</button><button data-zm="actual">实际</button></div><div class="rd-set-row"><span>原页对照</span>' +
              '<button data-left="toggle" class="rd-left-toggle">隐藏</button></div><div class="rd-set-row"><span>公式识别</span>' +
              '<button class="rd-formula-toggle" title="用视觉模型把公式转成 LaTeX">开</button></div><div class="rd-set-group">翻译</div><div class="rd-set-row"><span>操作</span>' +
              '<button class="rd-retry-page" title="忽略缓存，重新翻译当前页">重译本页</button><button class="rd-retry-fail" title="只补译没有译文的段落，不动已译内容">重试失败段</button>' +
              '<button class="rd-gloss-open" title="查看 / 编辑本文术语表">术语表</button></div><div class="rd-gloss hidden">' +
              '<div class="rd-gloss-head"><span>术语表</span><b class="rd-gloss-n"></b><button class="rd-gloss-regen" title="从全文重新抽取">重新生成</button>' +
                '<button class="rd-gloss-save">保存</button></div><div class="rd-gloss-list"></div></div><div class="rd-set-group">导出</div>' +
            '<div class="rd-set-row rd-exp-row"><span>重排导出</span><button data-exp="mono" title="纯译文重排：字体嵌入、标题书签、页码">仅译文 PDF</button>' +
              '<button data-exp="dual" title="原文 + 译文对照，适合精读">双语 PDF</button><button data-exp="md" title="Markdown，公式与图表以图片内嵌">Markdown</button></div>' +
            '<div class="rd-set-row rd-exp-row"><span>版式导出</span><button data-exp="layout-mono" title="保留原页版式：图表 / 公式 / 表格不动，译文原位覆盖">版式译文 PDF</button>' +
              '<button data-exp="layout-dual" title="同页左右并排：左原页 / 右译页">版式双语 PDF</button></div></div></aside><aside class="rd-dock hidden" aria-label="AI 陪伴栏"></aside></div>' +
      '<div class="rd-meta-modal hidden"><div class="rd-meta-card"><div class="rd-meta-head"><span>文献信息</span><button class="rd-meta-x" title="关闭">✕</button></div>' +
          '<label class="rd-meta-field">标题<input data-m="title"></label><label class="rd-meta-field">作者<input data-m="authors" placeholder="多位作者用逗号分隔"></label>' +
          '<div class="rd-meta-row"><label class="rd-meta-field">年份<input data-m="year" inputmode="numeric"></label>' +
            '<label class="rd-meta-field">出处<input data-m="venue" placeholder="期刊 / 会议 / arXiv"></label></div><label class="rd-meta-field">DOI<input data-m="doi"></label>' +
          '<label class="rd-meta-field">标签<input data-m="tags" placeholder="逗号分隔，如：方法, 极值组合"></label>' +
          '<label class="rd-meta-field">摘要<textarea data-m="abstract" rows="3"></textarea></label><div class="rd-meta-acts"><button data-meta-cancel>取消</button>' +
            '<button data-meta-save class="primary">保存</button></div></div>' +
      '</div>';
    barEl = root.querySelector('.rd-bar');
    if (barEl) barEl.dataset.rdGid = gid;
    RD.root = root;
    try {
      if (gid === 'left' && localStorage.getItem('rd_fullscreen') === '1') {
        root.classList.add('rd-fullscreen');
        document.documentElement.classList.add('rd-immersive');   // 标题栏也一起藏掉
        if (window.gmWin && typeof window.gmWin.setFullScreen === 'function') {
          window.gmWin.setFullScreen(true);                        // 上次退出时在全屏，这次恢复
        }
      }
    } catch (e) { /* 忽略 */ }
    // 默认挂进 IDE 编辑区（像普通代码文件一样占工作区）；
    // 上次退出时是全屏则挂 body，避免被 IDE 面板的 overflow 裁切。
    mountReaderHost(root, root.classList.contains('rd-fullscreen'));
    RDR.loadPrefs();
    applyPrefs();
    wireShell(root);
    syncFullBtn(root);
    // 工作区宽度变化（IDE 对话栏折叠、笔记停靠、侧栏拖动）时重排页面。
    if (window.ResizeObserver && !RD._ro) {
      RD._ro = new ResizeObserver(function () {
        clearTimeout(RD._roT);
        RD._roT = setTimeout(function () {
          if (root.classList.contains('hidden')) return;
          var w = root.getBoundingClientRect().width;
          // 停靠笔记 / 宽对话栏会把阅读区压窄：左导航跟着收窄，别把正文挤没。
          root.classList.toggle('rd-narrow', w < 620);
          root.classList.toggle('rd-tight', w < 480);
          // 三栏 / 四栏挤压时先收起目录；用户手动展开后不自动覆盖。
          if (w > 0 && w < 760 && !root._rdNavPinned
            && !root.classList.contains('rd-nav-hidden')) {
            toggleReaderNav(true, 'auto');
            return;
          }
          resizePages();
          if (RD.transOn) rerenderTransVisible();
        }, 90);
      });
      RD._ro.observe(root);
    }
    // 笔记停靠时再让一步：收起 IDE 文件树与阅读器目录，把宽度给论文正文。
    if (window.MutationObserver && !RD._dockObs) {
      RD._dockObs = new MutationObserver(function () {
        var r = instRoot;
        if (!r || r.classList.contains('hidden')) return;
        if (!document.documentElement.classList.contains('notes-docked')) {
          // 笔记关闭后空间回来了：把因窄布局自动收起的目录展开。
          if (r._rdNavAutoCollapsed && !r._rdNavPinned
            && r.getBoundingClientRect().width >= 820) {
            toggleReaderNav(false, 'auto');
          }
          return;
        }
        collapseIdeSideForReading(r);
        var w = r.getBoundingClientRect().width;
        if (w > 0 && w < 820 && !r._rdNavPinned) toggleReaderNav(true, 'auto');
      });
      RD._dockObs.observe(document.documentElement, {
        attributes: true, attributeFilter: ['class'],
      });
    }
    return root;
  }

  /* 阅读器宿主：优先 IDE 编辑区，其次 #main，最后 body。
     IDE 编辑区是 position:relative 的 .ide-editor-wrap，阅读器 absolute inset:0
     正好占住「普通代码文件」的位置，同时保留左侧对话栏、活动栏与顶栏。 */
  function readerHost() {
    var ide = document.getElementById('ide-panel');
    if (ide && !ide.classList.contains('hidden')) {
      // 分屏时挂到本实例所属分组的编辑区，另一栏保持可见
      var wrap = (gid && typeof ideGroupWrap === 'function' && ideGroupWrap(gid))
        || (typeof ideActiveWrap === 'function' && ideActiveWrap())
        || ide.querySelector('.ide-editor-wrap');
      if (wrap) return { el: wrap, cls: 'rd-in-editor' };
    }
    var main = document.getElementById('main');
    if (main) return { el: main, cls: 'rd-in-main' };
    return { el: document.body, cls: 'rd-in-body' };
  }

  function mountReaderHost(root, fullscreen) {
    // 全屏时必须挂 body：IDE 面板有 overflow:hidden，fixed 子节点会被裁到面板内。
    var host = fullscreen
      ? { el: document.body, cls: 'rd-in-body' }
      : readerHost();
    if (root.parentNode !== host.el) host.el.appendChild(root);
    root.classList.remove('rd-in-editor', 'rd-in-main', 'rd-in-body');
    root.classList.add(host.cls);
    var ide = document.getElementById('ide-panel');
    if (ide) ide.classList.toggle('rd-reading', host.cls === 'rd-in-editor'
      || !!document.querySelector('.rd-root.rd-in-editor:not(.hidden)'));
    if (host.cls === 'rd-in-editor') {
      clampIdeChatForReading(root);
      collapseIdeSideForReading(root);
    }
    if (typeof ideSyncSurface === 'function') ideSyncSurface();
    return host;
  }

  /* 阅读时临时收起 IDE 文件树（不写配置）：把宽度让给阅读区；
     关闭阅读器时恢复。用户也可以随时点活动栏把文件树再拉出来。 */
  function collapseIdeSideForReading(root) {
    if (typeof window.ideSetSideHidden !== 'function') return;
    var sides = document.querySelector('#ide-sides');
    if (!sides || sides.classList.contains('collapsed')) return;
    // 用户中途又把文件树拉出来时，笔记停靠会再次收起它；关闭阅读器再恢复。
    root._rdSideSaved = true;
    window.ideSetSideHidden(true, false);
  }

  function restoreIdeSide(root) {
    if (!root._rdSideSaved) return;
    root._rdSideSaved = false;
    if (typeof window.ideSetSideHidden === 'function') {
      window.ideSetSideHidden(false, false);
    }
  }

  /* 目录 / 导航是常驻占宽的侧栏：阅读区被笔记、AI 对话挤压时自动收起，
     需要时点顶栏 ☰ 再展开。手动操作后本次阅读不再自动覆盖。 */
  function toggleReaderNav(force, source) {
    var root = instRoot;
    if (!root) return;
    var next = typeof force === 'boolean'
      ? force : !root.classList.contains('rd-nav-hidden');
    root.classList.toggle('rd-nav-hidden', next);
    if (source === 'auto') {
      root._rdNavAutoCollapsed = next;
    } else {
      root._rdNavPinned = true;
      root._rdNavAutoCollapsed = false;
    }
    var btn = rdQ('.rd-actions [data-act="nav"]', root);
    if (btn) {
      btn.classList.toggle('on', !next);
      btn.title = next ? '展开目录 / 导航' : '收起目录 / 导航';
    }
    setTimeout(function () {
      resizePages();
      if (RD.transOn) rerenderTransVisible();
    }, 80);
  }

  /* 阅读器占编辑区时，如果右侧 AI 对话栏被拉得很宽，临时收到 380px，
     让阅读区拿到可读宽度；关闭阅读器时恢复用户原来的宽度。
     380 而不是 420：对话栏仍能正常读消息，论文正文多拿 40px。 */
  var RD_CHAT_CLAMP = 380;
  function clampIdeChatForReading(root) {
    if (root._rdChatW != null) return;
    var col = document.querySelector('.chat-col');
    var actual = col ? Math.round(col.getBoundingClientRect().width) : 0;
    // 460 是「明显挤到阅读区」的阈值；再窄的对话栏收窄收益不大，反而更挤。
    if (!actual || actual <= 460) return;
    root._rdChatW = actual;
    document.documentElement.style.setProperty('--ide-chat-w', RD_CHAT_CLAMP + 'px');
  }

  function restoreIdeChatWidth(root) {
    if (root._rdChatW == null) return;
    var cur = parseInt(getComputedStyle(document.documentElement)
      .getPropertyValue('--ide-chat-w'), 10);
    // 用户阅读时自己拖过分隔条，就不再覆盖他的新宽度。
    if (cur === RD_CHAT_CLAMP) {
      document.documentElement.style.setProperty('--ide-chat-w', root._rdChatW + 'px');
    }
    root._rdChatW = null;
  }

  function hideMore() {
    var m = $('.rd-more');
    if (m) m.classList.add('hidden');
    hideZoomMenu();
  }

  function toggleSettings(force) {
    var box = $('.rd-settings');
    if (!box) return;
    var show = typeof force === 'boolean' ? force : box.classList.contains('hidden');
    box.classList.toggle('hidden', !show);
    hideMore();
    if (show) {
      var s = $('.rd-set-scroll', box);
      if (s) s.scrollTop = 0;
    }
    setTimeout(resizePages, 80);
  }

  /* 左栏导航：目录 / 页面 / 批注 / 搜索，一次只显示一个面板 */
  function showNav(name) {
    var root = instRoot;
    if (!root) return;
    if (['toc', 'refs', 'thumbs', 'annos', 'find'].indexOf(name) < 0) name = 'toc';
    RD.nav = name;
    Array.prototype.forEach.call(root.querySelectorAll('[data-nav]'), function (b) {
      b.classList.toggle('on', b.dataset.nav === name);
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-nav-panel]'), function (p) {
      p.classList.toggle('hidden', p.dataset.navPanel !== name);
    });
    if (name === 'toc') {
      markTocActive();
    } else if (name === 'refs') {
      RD.thumbsOn = false;
      renderRefs();
    } else if (name === 'thumbs') {
      RD.thumbsOn = true;
      buildThumbs();
      setTimeout(function () { markThumbActive(true); resizePages(); }, 40);
    } else if (name === 'annos') {
      RD.thumbsOn = false;
      renderAnnoDrawer();
    } else if (name === 'find') {
      RD.thumbsOn = false;
      var inp = $('.rd-find-input', root);
      if (inp) { inp.focus(); inp.select(); if (inp.value.trim()) findSchedule(); }
    }
    if (name !== 'thumbs') setTimeout(resizePages, 60);
  }

  /* 目录：优先用服务端结构分析的 sections（正文 / 附录 / 参考文献分组），
     旧缓存没有 structure 时退回标题块。 */
  function buildToc() {
    var box = $('.rd-toc');
    if (!box) return;
    var secs = (RD.doc && RD.doc.structure && RD.doc.structure.sections) || [];
    if (!secs.length) {
      var heads = ((RD.doc && RD.doc.blocks) || []).filter(function (b) {
        return b.kind === 'heading' && String(b.text || '').trim();
      });
      secs = heads.map(function (b) {
        return {
          id: b.id, page: b.page, title: String(b.text).trim(),
          level: Number(b.level) || 1, group: 'body',
        };
      });
    }
    if (!secs.length) {
      box.innerHTML = '<div class="rd-toc-empty">这份文档没有可识别的标题</div>';
      return;
    }
    var labels = { body: '正文', appendix: '附录', references: '参考文献' };
    var html = '';
    ['body', 'appendix', 'references'].forEach(function (group) {
      var list = secs.filter(function (s) { return (s.group || 'body') === group; });
      if (!list.length) return;
      html += '<div class="rd-toc-group">' + labels[group] + '</div>';
      html += list.map(function (s) {
        var lv = Math.max(1, Math.min(3, Number(s.level) || 1));
        return '<button class="rd-toc-row" data-id="' + escapeHtml(s.id) + '" data-page="' + s.page + '"' +
          ' style="--lv:' + (lv - 1) + '">' +
          '<span class="rd-toc-t">' + escapeHtml(String(s.title || '').trim().slice(0, 120)) + '</span>' +
          '<span class="rd-toc-p">' + s.page + '</span></button>';
      }).join('');
    });
    box.innerHTML = html;
    Array.prototype.forEach.call(box.querySelectorAll('.rd-toc-row'), function (row) {
      row.onclick = function () {
        var page = Number(row.dataset.page) || 1;
        var id = row.dataset.id;
        goPage(page);
        // 纯原文 / Word / PPT：目录要滚动右侧文本流；原页与译页只翻页
        if (RD.mode !== 'orig') return;
        ensureFlow().then(function () {
          var el = RD.blockEls[id];
          if (!el) return;
          el.scrollIntoView({ block: 'start', behavior: GM_SMOOTH });
          el.classList.add('rd-flash');
          setTimeout(function () { el.classList.remove('rd-flash'); }, 1200);
        });
      };
    });
    markTocActive();
  }

  function markTocActive() {
    var box = $('.rd-toc');
    if (!box) return;
    var rows = box.querySelectorAll('.rd-toc-row');
    var best = null;
    for (var i = 0; i < rows.length; i++) {
      if (Number(rows[i].dataset.page) <= RD.cur) best = rows[i];
      else break;
    }
    Array.prototype.forEach.call(rows, function (r) { r.classList.toggle('on', r === best); });
    if (best && RD.nav === 'toc') best.scrollIntoView({ block: 'nearest' });
  }

  /* 参考文献面板：结构化条目 + 引用次数；点击跳到条目所在页 / 阅读流。 */
  function refEntries() {
    var refs = RD.doc && RD.doc.references;
    return (refs && refs.entries) || [];
  }

  function refEntryById(id) {
    var list = refEntries();
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].id) === String(id)) return list[i];
    }
    return null;
  }

  function refLabel(entry) {
    if (!entry) return '';
    if (entry.number != null) return '[' + entry.number + ']';
    var first = String(entry.authors || '').split(/,|\band\b|&/)[0] || '';
    return (first.trim() || '文献') + (entry.year ? ' · ' + entry.year : '');
  }

  function renderRefs() {
    var box = $('.rd-ref-list');
    if (!box) return;
    var entries = refEntries().slice();
    var nEl = $('.rd-ref-n');
    if (nEl) nEl.textContent = entries.length ? String(entries.length) : '';
    if (!entries.length) {
      box.innerHTML = '<div class="rd-ref-empty">没有解析到参考文献（可能是作者-年份格式，或文档没有 References 区）</div>';
      return;
    }
    var cited = (RD.doc && RD.doc.references && RD.doc.references.cited) || [];
    var count = {};
    cited.forEach(function (c) { if (c && c.id) count[String(c.id)] = Number(c.count) || 0; });
    entries.sort(function (a, b) {
      var na = a.number == null ? 1e9 : Number(a.number);
      var nb = b.number == null ? 1e9 : Number(b.number);
      if (na !== nb) return na - nb;
      return String(a.title || a.raw || '').localeCompare(String(b.title || b.raw || ''));
    });
    box.innerHTML = entries.map(function (e) {
      var id = escapeHtml(String(e.id || ''));
      var title = String(e.title || e.raw || '').trim().slice(0, 220);
      var meta = [e.authors, e.venue, e.year, e.doi].filter(Boolean).join(' · ').slice(0, 220);
      var c = count[String(e.id)] || 0;
      return '<button class="rd-ref-row" data-ref-id="' + id + '" data-block="' + escapeHtml(String(e.block_id || '')) +
        '" data-page="' + (Number(e.page) || 1) + '">' +
        '<span class="rd-ref-no">' + escapeHtml(refLabel(e)) + '</span>' +
        '<span class="rd-ref-main"><span class="rd-ref-title">' + escapeHtml(title) + '</span>' +
        '<span class="rd-ref-meta">' + escapeHtml(meta || e.raw || '') + '</span></span>' +
        (c ? '<span class="rd-ref-cite">×' + c + '</span>' : '') + '</button>';
    }).join('');
    Array.prototype.forEach.call(box.querySelectorAll('.rd-ref-row'), function (row) {
      row.onclick = function () { jumpToRef(row.dataset.block, Number(row.dataset.page) || 1); };
    });
  }

  function jumpToRef(blockId, page) {
    var id = String(blockId || '');
    if (id && RD.mode === 'orig') {
      ensureFlow().then(function () {
        var el = RD.blockEls[id];
        if (!el) return;
        el.scrollIntoView({ block: 'start', behavior: GM_SMOOTH });
        el.classList.add('rd-flash');
        setTimeout(function () { el.classList.remove('rd-flash'); }, 1200);
      });
      return;
    }
    goPage(page || 1);
  }

  /* 正文里的引用角标：点 [12] 打开文献面板并定位条目。 */
  function openRefEntry(id) {
    showNav('refs');
    renderRefs();
    var row = $('.rd-ref-row[data-ref-id="' + String(id).replace(/"/g, '\\"') + '"]');
    if (!row) return;
    row.classList.add('on');
    row.scrollIntoView({ block: 'nearest' });
    setTimeout(function () { row.classList.remove('on'); }, 1600);
  }

  function wireShell(root) {
    Array.prototype.forEach.call(rdQA('[data-mode]', root), function (btn) {
      btn.onclick = function () { setMode(btn.dataset.mode); };
    });
    Array.prototype.forEach.call(rdQA('[data-act]', root), function (btn) {
      btn.onclick = function () {
        var act = btn.dataset.act;
        if (act === 'back') close();
        else if (act === 'prev') goPage(RD.cur - 1);
        else if (act === 'next') goPage(RD.cur + 1);
        else if (act === 'page') {
          // 点翻译才进入分栏：首次点用上次的分栏模式，之后只是重译本页
          if (!RD.transOn) setMode(modeForTranslate());
          rdEnsurePages([RD.cur], true);
        } else if (act === 'all') {
          RD.allRequested = true;
          if (!RD.transOn) setMode(modeForTranslate());
          translate(null);
          hideMore();
        } else if (act === 'settings') {
          toggleSettings();
        } else if (act === 'nav') {
          toggleReaderNav();
          hideMore();
        } else if (act === 'notes') {
          // 阅读器占 IDE 编辑区时，笔记默认停靠到右侧，不盖住阅读区。
          if (typeof window.notesDockOpen === 'function') window.notesDockOpen();
          else if (typeof window.notesOpen === 'function') window.notesOpen();
          else toast('笔记面板未加载，请刷新页面', 'error');
          hideMore();
        } else if (act === 'more') {
          var more = $('.rd-more', root);
          if (more) more.classList.toggle('hidden');
        } else if (act === 'ocr') {
          hideMore();
          startOcr();
        } else if (act === 'meta') {
          showDocMeta();
          hideMore();
        } else if (act === 'anno-export') {
          exportAnnos();
          hideMore();
        } else if (act === 'annos') {
          toggleAnnoDrawer(true);
          hideMore();
        } else if (act === 'find') toggleFind();
        else if (act === 'thumbs') {
          toggleThumbs();
          hideMore();
        } else if (act === 'full') {
          toggleFullscreen();
          hideMore();
        }
      };
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-fs]'), function (b) {
      b.onclick = function () { bumpText(b.dataset.fs === '+' ? 1 : -1); };
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-lh]'), function (b) {
      b.onclick = function () { prefs.lh = Number(b.dataset.lh); applyPrefs(); savePrefs(); };
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-zm]'), function (b) {
      b.onclick = function () { setZoomMode(b.dataset.zm); };
    });
    Array.prototype.forEach.call(rdQA('[data-zoom]', root), function (b) {
      b.onclick = function () {
        var z = b.dataset.zoom;
        if (z === 'menu') {
          var menu = rdQ('.rd-zoommenu', root);
          if (menu) {
            var opening = menu.classList.contains('hidden');
            menu.classList.toggle('hidden');
            if (opening) {
              var zi = rdQ('.rd-zoominput', root);
              if (zi) {
                zi.value = String(Math.round(RD.zoom * 100));
                setTimeout(function () { try { zi.focus(); zi.select(); } catch (err) { /* 忽略 */ } }, 0);
              }
            }
          }
          var more = $('.rd-more', root);
          if (more) more.classList.add('hidden');
          return;
        }
        zoomStep(Number(z) || 1);
      };
    });
    Array.prototype.forEach.call(root.querySelectorAll('[data-zset]'), function (b) {
      b.onclick = function () {
        setZoom(Number(b.dataset.zset) || 1);
        hideZoomMenu();
      };
    });
    var zoomInput = rdQ('.rd-zoominput', root);
    var zoomApply = rdQ('.rd-zoomapply', root);
    var applyZoomInput = function () {
      if (!zoomInput) return;
      var pct = parseFloat(String(zoomInput.value || '').replace(/[%％\s]/g, ''));
      if (!isFinite(pct)) {
        zoomInput.value = String(Math.round(RD.zoom * 100));
        return;
      }
      setZoom(pct / 100);
      applyPrefs();
      hideZoomMenu();
    };
    if (zoomInput) {
      zoomInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          applyZoomInput();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          zoomInput.value = String(Math.round(RD.zoom * 100));
          hideZoomMenu();
        }
      });
      zoomInput.addEventListener('focus', function () { zoomInput.select(); });
    }
    if (zoomApply) zoomApply.onclick = applyZoomInput;
    var pageInput = rdQ('.rd-pageinput', root);
    if (pageInput) {
      pageInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          var n = parseInt(pageInput.value, 10);
          if (n) goPage(n);
          pageInput.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          pageInput.value = String(RD.cur);
          pageInput.blur();
        }
      });
      pageInput.addEventListener('blur', function () { pageInput.value = String(RD.cur); });
    }
    var findInput = $('.rd-find-input', root);
    if (findInput) {
      findInput.addEventListener('input', function () { findSchedule(); });
      findInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          findStep(e.shiftKey ? -1 : 1);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          toggleFind(false);
        }
      });
    }
    Array.prototype.forEach.call(root.querySelectorAll('[data-pz]'), function (b) {
      b.onclick = function () { zoomStep(b.dataset.pz === '+' ? 1 : -1); };
    });
    var lt = $('.rd-left-toggle', root);
    if (lt) {
      lt.onclick = function () {
        prefs.left = !prefs.left;
        applyPrefs();
        savePrefs();
        setTimeout(rerenderVisible, 60);
      };
    }
    wireSplitter(root);
    wireSelection(root);
    var ft = $('.rd-formula-toggle', root);
    if (ft) {
      ft.onclick = function () {
        prefs.formula = !prefs.formula;
        applyPrefs();
        savePrefs();
        Array.prototype.forEach.call(instRoot.querySelectorAll('.rd-fig.rd-eq'), function (fig) {
          if (!prefs.formula) {
            fig.classList.remove('ai');
            fig.dataset.ai = 'done';       // 已识别过，下次开启直接复用
            return;
          }
          if (fig.dataset.latex) renderLatex(fig, fig.dataset.latex);
          else if (fig.dataset.loaded) maybeFormula(fig.querySelector('img'));
        });
      };
    }
    Array.prototype.forEach.call(root.querySelectorAll('[data-exp]'), function (btn) {
      btn.onclick = function () { exportDoc(btn.dataset.exp); };
    });
    var retryBtn = $('.rd-retry-page', root);
    if (retryBtn) {
      retryBtn.onclick = function () {
        if (RD.streaming) { toast('正在翻译，稍后再试'); return; }
        translate([RD.cur], true);
      };
    }
    var retryFail = $('.rd-retry-fail', root);
    if (retryFail) {
      retryFail.onclick = function () {
        if (RD.streaming) { toast('正在翻译，稍后再试'); return; }
        translate([RD.cur], false, true);
      };
    }
    var glossBtn = $('.rd-gloss-open', root);
    if (glossBtn) {
      glossBtn.onclick = function () {
        var box = $('.rd-gloss', root);
        if (!box) return;
        var show = box.classList.contains('hidden');
        box.classList.toggle('hidden', !show);
        if (show) loadGlossary();
      };
    }
    var glossRegen = $('.rd-gloss-regen', root);
    if (glossRegen) glossRegen.onclick = function () { regenGlossary(glossRegen); };
    var glossSave = $('.rd-gloss-save', root);
    if (glossSave) glossSave.onclick = saveGlossary;
    // 顶栏按钮：点下去先清掉文本选区。否则浏览器会把「选中的文字」滚回视口，
    // 把 goPage 的滚动覆盖掉，看起来就是「点了没反应」。
    var bar = $('.rd-bar', root);
    bar.addEventListener('mousedown', function (e) {
      if (!e.target.closest('button')) return;
      e.preventDefault();
      try {
        var s = window.getSelection();
        if (s) s.removeAllRanges();
      } catch (err) { /* 忽略 */ }
    }, true);
    var drawer = $('.rd-anno-drawer', root);
    if (drawer) {
      var drawerX = $('.rd-anno-drawer-x', drawer);
      if (drawerX) drawerX.onclick = function () { toggleAnnoDrawer(false); };
      var metaBtn = $('.rd-anno-meta', drawer);
      if (metaBtn) metaBtn.onclick = showDocMeta;
      var expBtn = $('.rd-anno-export', drawer);
      if (expBtn) expBtn.onclick = exportAnnos;
      Array.prototype.forEach.call(drawer.querySelectorAll('[data-f]'), function (b) {
        b.onclick = function () {
          annoFilter = b.dataset.f || 'all';
          Array.prototype.forEach.call(drawer.querySelectorAll('[data-f]'), function (x) {
            x.classList.toggle('on', x === b);
          });
          renderAnnoDrawer();
        };
      });
    }
    // 左栏导航：目录 / 页面 / 批注 / 搜索
    Array.prototype.forEach.call(root.querySelectorAll('[data-nav]'), function (b) {
      b.onclick = function () { showNav(b.dataset.nav); };
    });
    var setX = $('.rd-set-x', root);
    if (setX) setX.onclick = function () { toggleSettings(false); };
    // 点空白处收起「更多」菜单与设置抽屉；点抽屉/菜单内部不关
    document.addEventListener('mousedown', function (e) {
      var more = $('.rd-more', root);
      if (more && !more.classList.contains('hidden') && !e.target.closest('.rd-more')
          && !e.target.closest('[data-act="more"]')) {
        more.classList.add('hidden');
      }
      var zmenu = rdQ('.rd-zoommenu', root);
      if (zmenu && !zmenu.classList.contains('hidden') && !e.target.closest('.rd-zoomgroup')) {
        zmenu.classList.add('hidden');
      }
      var set = $('.rd-settings', root);
      if (set && !set.classList.contains('hidden') && !e.target.closest('.rd-settings')
          && !e.target.closest('[data-act="settings"]')) {
        set.classList.add('hidden');
        setTimeout(resizePages, 60);
      }
    });
    var metaModal = $('.rd-meta-modal', root);
    if (metaModal) {
      $('.rd-meta-x', metaModal).onclick = function () { metaModal.classList.add('hidden'); };
      $('[data-meta-cancel]', metaModal).onclick = function () { metaModal.classList.add('hidden'); };
      $('[data-meta-save]', metaModal).onclick = saveDocMeta;
      metaModal.addEventListener('mousedown', function (e) {
        if (e.target === metaModal) metaModal.classList.add('hidden');
      });
    }
    // 真正滚动的是 .rd-right（.rd-flow 只有内容高度，自身不滚）
    $('.rd-right', root).addEventListener('scroll', onFlowScroll, { passive: true });
    $('.rd-left', root).addEventListener('scroll', onLeftScroll, { passive: true });
    // 用户手动滚左栏后 800ms 内不让右栏的页同步把它抢回去
    $('.rd-left', root).addEventListener('wheel', function () { RD.leftManualUntil = Date.now() + 800; }, { passive: true });
    $('.rd-left', root).addEventListener('touchmove', function () { RD.leftManualUntil = Date.now() + 800; }, { passive: true });
    // Ctrl / Cmd + 滚轮（含触控板双指捏合）：以指针位置为锚点缩放页面
    root.addEventListener('wheel', function (e) {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (RD.fileType !== 'pdf') return;
      if (e.target && e.target.closest && e.target.closest('.rd-settings, .rd-more, .rd-zoommenu, .rd-meta-modal')) return;
      e.preventDefault();
      if (RD.mode === 'orig') return;      // 纯原文阅读流不缩放页面
      var dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16;
      else if (e.deltaMode === 2) dy *= 400;
      dy = Math.max(-160, Math.min(160, dy));
      var k = Math.exp(-dy * 0.0025);
      if (!isFinite(k) || Math.abs(k - 1) < 0.0005) return;
      setZoom(RD.zoom * k, { x: e.clientX, y: e.clientY });
    }, { passive: false });
    document.addEventListener('keydown', onKey, true);
  }

  /* ---------- 选中片段：精准翻译 / 提问 ---------- */

  /* KaTeX 会把一条公式拆成 MathML + HTML 两份：直接 toString 会把公式读两遍，
     还会夹带零宽字符和噪声字形。这里沿真实 DOM 走一遍选区，遇到公式就整体
     换回原始 TeX —— 这样「从公式中间开始划」也能拿到完整公式。 */
  function katexTex(k) {
    var ann = k.querySelector ? k.querySelector('annotation[encoding="application/x-tex"]') : null;
    if (ann && ann.textContent) return ann.textContent;
    return (k.getAttribute && k.getAttribute('data-latex')) || '';
  }

  function cleanRangeText(range) {
    if (!range) return '';
    var root = range.commonAncestorContainer;
    if (root && root.nodeType !== 1) root = root.parentNode;
    if (!root) return '';
    var parts = [];
    var seen = [];
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var n;
    while ((n = walker.nextNode())) {
      if (!range.intersectsNode(n)) continue;
      var host = n.parentElement ? n.parentElement.closest('.katex') : null;
      if (host) {
        if (seen.indexOf(host) >= 0) continue;   // 一条公式只取一次
        seen.push(host);
        var tex = katexTex(host);
        if (tex) parts.push(' $' + tex + '$ ');
        continue;
      }
      var raw = n.nodeValue || '';
      // 选区两端的文本节点只取落在范围内的那一段
      if (range.startContainer === n || range.endContainer === n) {
        var s = range.startContainer === n ? range.startOffset : 0;
        var e = range.endContainer === n ? range.endOffset : raw.length;
        raw = raw.slice(s, e);
      }
      parts.push(raw);
    }
    var out = parts.join('').replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
    if (!out && root.closest && root.closest('.katex')) {
      var t = katexTex(root.closest('.katex'));
      if (t) out = '$' + t + '$';
    }
    return out;
  }

  /* 复制专用：PDF 原页的文字层是一堆绝对定位的 span，没有 <br> / 块级元素，
     单靠 innerText 或 toString() 拿不到换行与词间空格。这里按 span 的几何位置
     还原：纵向跳行补 \n，横向有间隙且两边都不是空白时补一个空格。 */
  function pdfRangeText(range) {
    if (!range) return '';
    var root = range.commonAncestorContainer;
    if (root && root.nodeType !== 1) root = root.parentNode;
    if (!root) return '';
    var parts = [];
    var prev = null;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var n;
    while ((n = walker.nextNode())) {
      if (!range.intersectsNode(n)) continue;
      var raw = n.nodeValue || '';
      if (range.startContainer === n || range.endContainer === n) {
        var s = range.startContainer === n ? range.startOffset : 0;
        var e = range.endContainer === n ? range.endOffset : raw.length;
        raw = raw.slice(s, e);
      }
      if (!raw) continue;
      var el = n.parentElement;
      var rect = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (rect && rect.width && rect.height) {
        if (prev) {
          var lineH = Math.max(4, Math.min(rect.height, prev.height));
          if (rect.top - prev.top > lineH * 0.6) {
            if (parts.length && !/\n$/.test(parts[parts.length - 1])) parts.push('\n');
          } else if (rect.left - prev.right > lineH * 0.18) {
            var last = parts.length ? parts[parts.length - 1].slice(-1) : '';
            if (!/\s/.test(last) && !/^\s/.test(raw)) parts.push(' ');
          }
        }
        prev = rect;
      }
      parts.push(raw);
    }
    return parts.join('')
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/^(?:[ \t]*\n)+/, '')
      .replace(/\n+$/, '');
  }

  /* 段落上下文同样带公式：用同一套清洗，避免把 KaTeX 的字形噪声发给模型 */
  function cleanNodeText(el) {
    if (!el) return '';
    var r = document.createRange();
    try { r.selectNodeContents(el); } catch (e) { return (el.textContent || '').trim(); }
    return cleanRangeText(r);
  }

  function wireSelection(root) {
    // 左栏原页的划词也走 SelKit（见 captureLeftPageSelection）：浮层 + 联动都在那里做。
    // 问答 / 翻译 / 批注统一由 AskKit 面板承载，这里只注册阅读器适配器。
    registerReaderSelection();
  }

  /* 阅读器的划词浮层由 selkit.js 统一渲染；问答 / 翻译 / 批注面板交给 askkit.js。 */
  var selKitRegistered = false;

  function registerReaderSelection() {
    if (selKitRegistered || !window.SelKit) return;
    selKitRegistered = true;
    window.SelKit.register({
      id: 'reader-' + gid,
      roots: function () {
        return [
          $('.rd-pages'),   // 左栏原页（PDF 文本层）
          $('.rd-flow'),    // 右侧阅读流（原文 / 译文）
          $('.rd-tpages'),  // 右侧版式译页
        ];
      },
      maxText: 1600,
      capture: function (range) {
        var pages = $('.rd-pages');
        if (pages && pages.offsetParent !== null
          && pages.contains(range.commonAncestorContainer)) {
          var left = captureLeftPageSelection(range);
          if (left) left.label = 'PDF · 第 ' + (left.page || '?') + ' 页';
          return left;
        }
        var tpages = $('.rd-tpages');
        var inDst = !!(tpages && tpages.offsetParent !== null
          && tpages.contains(range.commonAncestorContainer));
        var ctx = inDst ? capturePageSelection(range) : captureFlowSelection(range);
        if (!ctx) return null;
        var where = ctx.side === 'dst' ? '译页' : 'PDF';
        ctx.label = where + ' · 第 ' + (ctx.page || '?') + ' 页';
        return ctx;
      },
      actions: [
        { id: 'ask', label: '提问', icon: 'chat', primary: true,
          run: function (ctx) { openReaderAsk(ctx && ctx.rect); } },
        { id: 'quote', label: '引用', icon: 'note', primary: true,
          run: function (ctx) {
            if (typeof addQuote !== 'function') return;
            var text = (ctx && ctx.text) || sel.text;
            if (!text) return;
            addQuote(text, (ctx && ctx.label) || readerSelLabel());
            toast('已引用到对话');
          } },
        { id: 'copy', label: '复制', icon: 'copy', primary: true,
          run: function (ctx) { copySelection(ctx && ctx.copy_text); } },
        { id: 'translate', label: '翻译', icon: 'book',
          run: function (ctx) { openReaderAsk(ctx && ctx.rect, 'translate'); } },
        { id: 'hl', label: '高亮', icon: 'check-square',
          run: function (ctx) { openReaderAsk(ctx && ctx.rect, 'hl'); } },
        { id: 'note', label: '批注', icon: 'pencil',
          run: function (ctx) { openReaderAsk(ctx && ctx.rect, 'note'); } },
        { id: 'excerpt', label: '摘录', icon: 'copy',
          run: function () { excerptSelection(); } },
        { id: 'capture', label: '记入笔记', icon: 'note',
          run: function (ctx) { captureReaderSelection(ctx && ctx.rect); } },
      ],
    });
  }

  function captureFlowSelection(range) {
    if (!RD.doc) return null;
    var text = cleanRangeText(range);
    if (text.length < 2 || text.length > 1600) return null;
    var flow = $('.rd-flow');
    if (!flow || !flow.contains(range.commonAncestorContainer)) return null;
    var node = range.commonAncestorContainer;
    var host = node.nodeType === 1 ? node : node.parentElement;
    var blk = host && host.closest ? host.closest('.rd-block') : null;
    // 跨块选 / 从公式图起划时，公共祖先会落在阅读流容器上，closest 找不到段落；
    // 退化为「与选区相交的第一个块」，保证批注仍能挂到具体段落上。
    if (!blk) {
      var blocks = flow.querySelectorAll('.rd-block, .rd-fig');
      for (var i = 0; i < blocks.length; i++) {
        if (range.intersectsNode(blocks[i])) { blk = blocks[i]; break; }
      }
    }
    var src = blk ? blk.querySelector('.rd-src') : null;
    var dst = blk ? blk.querySelector('.rd-dst') : null;
    var copyText = (window.SelKit && typeof window.SelKit.plainText === 'function')
      ? window.SelKit.plainText(range) : text;
    sel.text = text;
    sel.copyText = copyText || text;
    sel.ctx = src ? cleanNodeText(src).slice(0, 600) : '';
    sel.blockId = blk ? (blk.dataset.id || '') : '';
    sel.page = blk ? Number(blk.dataset.page || 0) : 0;
    sel.side = (dst && dst.contains(node)) ? 'dst' : 'src';
    sel.question = '';
    sel.answer = '';
    var rect = range.getBoundingClientRect();
    linkFromFlowSelection();      // 选中即联动左栏原文
    return { text: text, copy_text: sel.copyText, rect: rect, page: sel.page,
             blockId: sel.blockId, side: sel.side };
  }

  /* 译页模式划词：译文是普通 DOM，选区按 .rd-tblock 的 data-id 归段，side 记成 dst。 */
  function capturePageSelection(range) {
    if (!RD.doc) return null;
    var text = cleanRangeText(range);
    if (text.length < 2 || text.length > 1600) return null;
    var host = range.commonAncestorContainer;
    host = host.nodeType === 1 ? host : host.parentElement;
    var box = host && host.closest ? host.closest('.rd-tblock') : null;
    if (!box) {
      // 跨块选中：退化到与选区相交的第一个块
      var all = instRoot.querySelectorAll('.rd-tpages .rd-tblock');
      for (var i = 0; i < all.length; i++) {
        if (range.intersectsNode(all[i])) { box = all[i]; break; }
      }
    }
    if (!box) return null;
    var b = (RD.blockById || {})[box.dataset.id] || {};
    sel.text = text;
    sel.copyText = (window.SelKit && typeof window.SelKit.plainText === 'function')
      ? (window.SelKit.plainText(range) || text) : text;
    sel.ctx = String(b.text || '').slice(0, 600);
    sel.blockId = box.dataset.id || '';
    var pageEl = box.closest('.rd-tpage');
    sel.page = pageEl ? Number(pageEl.dataset.page || 0) : 0;
    sel.side = 'dst';
    sel.question = '';
    sel.answer = '';
    var rect = range.getBoundingClientRect();
    // 右 → 左：译页划词时在左栏标出对应的原文段落
    linkToLeftPage(sel.page, sel.blockId, String(b.text || ''));
    return { text: text, copy_text: sel.copyText, rect: rect, page: sel.page,
             blockId: sel.blockId, side: sel.side };
  }

  /* 左栏原页划词：选区文字是原文，先按页找对应的 block，
     浮层照常弹出；批注 / 高亮 / 摘录都挂在这个 block 上、渲染在右侧
     （阅读流的 .rd-src 或版式译页的覆盖层），不会画回原页 canvas。 */
  function captureLeftPageSelection(range) {
    if (!RD.doc || RD.fileType !== 'pdf') return null;
    var host = range.commonAncestorContainer;
    host = host.nodeType === 1 ? host : host.parentElement;
    var pageEl = host && host.closest ? host.closest('.rd-page') : null;
    if (!pageEl) return null;
    var no = Number(pageEl.dataset.page || 0);
    var text = cleanRangeText(range);
    if (!no || text.length < 2 || text.length > 1600) return null;
    var rect = range.getBoundingClientRect();
    var b = findBlockForQuote(no, text);
    if (!b) {
      // 页眉 / 连字 / 图表注这类文字对不上块时，按选区的几何位置找最近的块
      var size = pageSize(no);
      var pr = pageEl.getBoundingClientRect();
      if (pr.width && pr.height) {
        b = findBlockNear(no,
          (rect.left + rect.width / 2 - pr.left) / pr.width * size.w,
          (rect.top + rect.height / 2 - pr.top) / pr.height * size.h);
      }
    }
    sel.text = text;
    sel.copyText = pdfRangeText(range) || text;
    sel.ctx = b ? String(b.text || '').slice(0, 600) : '';
    sel.blockId = b ? b.id : '';
    sel.page = no;
    // quote 是原文，记成 src：高亮落在右侧的原文段落上；
    // 版式译页没有原文字层，退化为块角标 —— 两边都在右侧，不碰左栏 canvas。
    sel.side = 'src';
    sel.question = '';
    sel.answer = '';
    linkToFlow(no, text, b);      // 左 → 右：标出对应译文块并滚过去
    return { text: text, copy_text: sel.copyText, rect: rect, page: no,
             blockId: sel.blockId, side: sel.side };
  }

  function copySelection(text) {
    var t = String(text || sel.copyText || sel.text || '');
    if (!t) return;
    copyText(t).then(function (ok) {
      toast(ok ? '已复制选中的文字' : '复制失败', ok ? 'ok' : 'error');
    });
  }

  /* ---------- 高亮 / 批注 / 批注抽屉 ---------- */
  var HL_COLORS = { yellow: 1, green: 1, blue: 1, pink: 1, purple: 1 };

  async function saveHighlight(color) {
    if (!RD.doc || !sel.blockId || !sel.text) { toast('先在段落里选中文字'); return false; }
    var r = await AnnoKit.save('reader', {
      session_id: sessionId(), path: RD.rel,
      block_id: sel.blockId, page: sel.page, side: sel.side,
      kind: 'highlight', color: color, quote: sel.text,
    });
    if (!r || !r.ok) { toast('高亮失败：' + ((r && r.error) || '')); return false; }
    RD.annos = r.items || [];
    applyReaderAnnos(sel.blockId);
    renderAnnoDrawer();
    toast('已高亮', 'ok');
    return true;
  }

  /* ---------- 划词问答：AskKit 统一面板 ---------- */

  function readerSelLabel() {
    return (sel.side === 'dst' ? '译页' : 'PDF') + ' · 第 ' + (sel.page || '?') + ' 页';
  }

  /* 划词直接记入笔记：目标笔记 / 收件箱 / 新建 + 我的想法，由笔记浮层统一处理。 */
  function captureReaderSelection(rect) {
    if (!sel.text) { toast('先选中一段文字'); return; }
    if (typeof window.notesCapture !== 'function') {
      toast('笔记面板未加载，请刷新页面', 'error');
      return;
    }
    window.notesCapture(sel.text, {
      rect: rect || sel.rect || null,
      title: readerDocTitle(),
      page: sel.page,
      block_id: sel.blockId,
      side: sel.side,
    });
  }

  function readerDocTitle() {
    return (RD.docMeta && RD.docMeta.title)
      || (RD.doc && (RD.doc.title || RD.doc.name)) || RD.rel || 'PDF';
  }

  /* AI 陪伴面：IDE 里复用右侧对话列；全屏 / 独立阅读用阅读器自带停靠栏。
     两种情况都不会浮在 PDF 上，也不占用论文正文的排版宽度。 */
  function readerAskDock() {
    var root = instRoot;
    if (!root) return null;
    var chatCol = document.querySelector('.chat-col');
    var inEditor = root.classList.contains('rd-in-editor');
    if (inEditor && chatCol && chatCol.offsetParent !== null) {
      if (typeof ideChatFolded === 'function' && ideChatFolded()
          && typeof ideChatSetFold === 'function') {
        ideChatSetFold(false);
      }
      chatCol.classList.add('rd-ask-dock');
      return { el: chatCol, kind: 'ide' };
    }
    var dock = root.querySelector('.rd-dock');
    if (dock) {
      dock.classList.remove('hidden');
      root.classList.add('rd-dock-open');
      return { el: dock, kind: 'reader' };
    }
    return null;
  }

  function closeReaderAskDock() {
    var col = document.querySelector('.chat-col.rd-ask-dock');
    if (col) col.classList.remove('rd-ask-dock');
    var root = instRoot;
    if (root) {
      root.classList.remove('rd-dock-open');
      var dock = root.querySelector('.rd-dock');
      if (dock) dock.classList.add('hidden');
    }
    setTimeout(function () { resizePages(); }, 40);
  }

  /* 全屏切换 / 退出全屏：AskKit 还开着就换到新的陪伴面（IDE 对话列 ↔ 阅读器停靠栏） */
  function redockReaderAsk() {
    if (!window.AskKit || typeof window.AskKit.redock !== 'function') return;
    var cur = window.AskKit.current;
    if (!cur || cur.source !== 'reader') return;
    var panel = document.querySelector('.askkit');
    if (!panel || panel.classList.contains('hidden')) return;
    var oldCol = document.querySelector('.chat-col.rd-ask-dock');
    if (oldCol) oldCol.classList.remove('rd-ask-dock');
    var root = instRoot;
    if (root) {
      root.classList.remove('rd-dock-open');
      var oldDock = root.querySelector('.rd-dock');
      if (oldDock) oldDock.classList.add('hidden');
    }
    var target = readerAskDock();
    window.AskKit.redock(target ? target.el : null);
    setTimeout(function () { resizePages(); }, 40);
  }

  function openReaderAsk(rect, extraId) {
    if (!sel.text) return;
    if (!window.AskKit) { toast('问答面板未加载，请刷新页面', 'error'); return; }
    var label = readerSelLabel();
    var wasOpen = !!(window.AskKit.current);
    var dock = readerAskDock();
    var kit = window.AskKit.open({
      scope: 'doc:' + RD.rel,
      source: 'reader',
      selection: {
        kind: 'reader', text: sel.text, context: sel.ctx,
        page: sel.page, block_id: sel.blockId, side: sel.side,
        title: readerDocTitle(),
      },
      anchor: 'pdf:' + sel.page + ':' + (sel.blockId || '') + '|'
        + String(sel.text).slice(0, 40),
      label: label,
      quote: sel.text,
      title: '划词问答',
      dockRoot: dock ? dock.el : null,
      onClose: closeReaderAskDock,
      // 停靠为常驻陪读栏：点正文 / 滚页面不关闭，只能点 ✕ 或 Esc
      persist: saveReaderAskAsAnno,
      // 把「原文 + 本轮问答」交给笔记的捕获浮层：可选当前笔记 / 收件箱 / 新建，
      // 还能填「我的想法」，不用退出阅读器。
      onCapture: captureReaderAsk,
      onQuote: function (text) {
        if (typeof addQuote !== 'function') return;
        addQuote(text, label);
        window.AskKit.close();
      },
      extras: [
        { id: 'translate', label: '翻译', run: readerTranslate },
        { id: 'hl', label: '高亮', run: readerHighlight },
        { id: 'note', label: '批注', run: readerNote },
      ],
    });
    if (!wasOpen) setTimeout(function () { resizePages(); }, 50);
    if (extraId && kit) kit.runExtra(extraId);
  }

  async function readerTranslate(kit) {
    kit.showTool('<div class="askkit-tool-loading">翻译中…</div>');
    try {
      var r = await api('/api/reader/selection', {
        session_id: sessionId(), text: sel.text, context: sel.ctx,
      });
      if (!r || !r.ok) throw new Error((r && r.error) || '翻译失败');
      var wrap = document.createElement('div');
      var body = document.createElement('div');
      body.textContent = r.text || '';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'askkit-note-save';
      btn.textContent = '复制译文';
      btn.onclick = function () {
        if (!r.text) return;
        copyText(r.text).then(function (ok) {
          toast(ok ? '已复制译文' : '复制失败', ok ? 'ok' : 'error');
        });
      };
      wrap.appendChild(body);
      wrap.appendChild(btn);
      kit.showTool(wrap);
    } catch (e) {
      kit.showTool('<div class="askkit-tool-err">翻译失败：'
        + escapeHtml((e && e.message) || e) + '</div>');
    }
  }

  function readerHighlight(kit) {
    var colors = [['yellow', '黄色'], ['green', '绿色'], ['blue', '蓝色'],
      ['pink', '粉色'], ['purple', '紫色']];
    var row = document.createElement('div');
    row.className = 'askkit-colors';
    colors.forEach(function (c) {
      var b = document.createElement('button');
      b.type = 'button';
      b.dataset.color = c[0];
      b.className = 'c-' + c[0];
      b.title = c[1];
      b.onclick = function () {
        saveHighlight(c[0]).then(function () { kit.hideTool(); });
      };
      row.appendChild(b);
    });
    kit.showTool(row);
  }

  function readerNote(kit) {
    var wrap = document.createElement('div');
    var ta = document.createElement('textarea');
    ta.className = 'askkit-note-input';
    ta.placeholder = '写批注…';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'askkit-note-save';
    btn.textContent = '保存批注';
    btn.onclick = function () {
      var txt = String(ta.value || '').trim();
      if (!txt) { ta.focus(); return; }
      saveNoteAnnotation(txt).then(function (ok) {
        if (ok) kit.showTool('<div>批注已保存</div>');
      });
    };
    wrap.appendChild(ta);
    wrap.appendChild(btn);
    kit.showTool(wrap);
    setTimeout(function () { ta.focus(); }, 0);
  }

  /* AskKit 的「记入笔记」：原文作为引用，最后一条回答作为正文；
     目标笔记与「我的想法」由 notesCapture 的浮层选择。 */
  function captureReaderAsk(qa, rect) {
    if (typeof window.notesCapture !== 'function') {
      toast('笔记面板未加载，请刷新页面', 'error');
      return;
    }
    var list = (qa && qa.history) || [];
    var last = list[list.length - 1];
    if (!last || !last.a) { toast('先提问再记入笔记', 'error'); return; }
    var quote = String((qa && qa.quote) || sel.text || '').trim();
    var text = (quote ? '> ' + quote.replace(/\n/g, '\n> ') + '\n\n' : '') + last.a;
    window.notesCapture(text, {
      question: last.q || '',
      rect: rect || null,
      title: readerDocTitle(),
      page: sel.page,
      block_id: sel.blockId,
      side: sel.side,
    });
  }

  async function saveReaderAskAsAnno(qa) {
    if (!RD.doc || !sel.blockId || !sel.text) throw new Error('这段内容没有对应的译文块');
    var r = await AnnoKit.save('reader', {
      session_id: sessionId(), path: RD.rel,
      block_id: sel.blockId, page: sel.page, side: sel.side,
      quote: sel.text, question: (qa && qa.question) || '',
      answer: (qa && qa.answer) || '',
    });
    if (!r || !r.ok) throw new Error((r && r.error) || '保存失败');
    RD.annos = r.items || [];
    applyReaderAnnos(sel.blockId);
    renderAnnoDrawer();
  }

  /* ---------- 学术：摘录 / 文献信息 / 引用 / 导出 ---------- */

  function citationLine(a) {
    var d = RD.docMeta || {};
    var c = (a && a.citation) || {};
    var authors = (c.authors && c.authors.length) ? c.authors : (d.authors || []);
    var year = c.year || d.year || '';
    var who = authors.length ? authors.join(', ') : (d.title || '文献');
    return who + (year ? ' (' + year + ')' : '') + ', p.' + ((a && a.page) || '?');
  }

  async function excerptSelection() {
    if (!RD.doc || !sel.text) { toast('先选中一段文字'); return; }
    var r = await api('/api/anno/excerpt', {
      session_id: sessionId(), path: RD.rel,
      block_id: sel.blockId, page: sel.page, side: sel.side, quote: sel.text,
    });
    if (!r || !r.ok) { toast('摘录失败：' + ((r && r.error) || '')); return; }
    RD.annos = r.items || [];
    applyReaderAnnos(sel.blockId);
    renderAnnoDrawer();
    toast('已摘录到笔记：' + (r.note || ''), 'ok');
  }

  function showDocMeta() {
    var m = $('.rd-meta-modal');
    if (!m) return;
    var d = RD.docMeta || {};
    var set = function (k, v) {
      var el = m.querySelector('[data-m="' + k + '"]');
      if (el) el.value = v == null ? '' : v;
    };
    set('title', d.title);
    set('authors', (d.authors || []).join(', '));
    set('year', d.year || '');
    set('venue', d.venue);
    set('doi', d.doi);
    set('tags', (d.tags || []).join(', '));
    set('abstract', d.abstract);
    m.classList.remove('hidden');
    var first = m.querySelector('[data-m="title"]');
    if (first) first.focus();
  }

  async function saveDocMeta() {
    var m = $('.rd-meta-modal');
    if (!m || !RD.doc) return;
    var val = function (k) {
      var el = m.querySelector('[data-m="' + k + '"]');
      return el ? String(el.value || '').trim() : '';
    };
    var r = await api('/api/doc/save', {
      session_id: sessionId(), path: RD.rel,
      title: val('title'), authors: val('authors'), year: val('year'),
      venue: val('venue'), doi: val('doi'), tags: val('tags'), abstract: val('abstract'),
    });
    if (!r || !r.ok) { toast('保存失败：' + ((r && r.error) || '')); return; }
    RD.docMeta = r.doc || null;
    m.classList.add('hidden');
    toast('文献信息已保存', 'ok');
    renderAnnoDrawer();
  }

  async function exportAnnos() {
    if (!RD.doc) return;
    var r = await api('/api/anno/export', {
      session_id: sessionId(), path: RD.rel, format: 'md',
    });
    if (!r || !r.ok) { toast('导出失败'); return; }
    downloadText(r.text || '', r.name || 'annotations.md', 'text/markdown;charset=utf-8');
    toast('已导出批注', 'ok');
  }

  async function saveNoteAnnotation(txt) {
    if (!RD.doc || !sel.blockId || !sel.text) { toast('先选中一段文字'); return false; }
    var text = String(txt || '').trim();
    if (!text) return false;
    var r = await AnnoKit.save('reader', {
      session_id: sessionId(), path: RD.rel,
      block_id: sel.blockId, page: sel.page, side: sel.side,
      kind: 'note', comment: text, quote: sel.text,
    });
    if (!r || !r.ok) { toast('保存失败：' + ((r && r.error) || '')); return false; }
    RD.annos = r.items || [];
    applyReaderAnnos(sel.blockId);
    renderAnnoDrawer();
    toast('批注已保存', 'ok');
    return true;
  }

  function clearBlockAnnos(el) {
    Array.prototype.forEach.call(el.querySelectorAll('.rd-anno-dot'), function (n) { n.remove(); });
    Array.prototype.forEach.call(el.querySelectorAll('mark.rd-hl'), function (m) {
      var p = m.parentNode;
      if (!p) return;
      while (m.firstChild) p.insertBefore(m.firstChild, m);
      p.removeChild(m);
      p.normalize();
    });
    el.classList.remove('has-anno');
  }

  /* 把 quote 在元素里包成 <mark>；找不到（译文重排 / 跨节点）返回 null，由左侧色条兜底。
     返回最后一个 mark：数字角标要贴在「高亮末尾」，和截图里的位置一致。 */
  function highlightIn(el, quote, color) {
    if (!el || !quote) return null;
    var full = el.textContent || '';
    var at = full.indexOf(quote);
    if (at < 0) return null;
    var end = at + quote.length;
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
    var nodes = [], pos = 0, n;
    while ((n = walker.nextNode())) {
      nodes.push({ node: n, start: pos, end: pos + n.nodeValue.length });
      pos += n.nodeValue.length;
    }
    var last = null;
    nodes.filter(function (t) { return t.end > at && t.start < end; }).forEach(function (t) {
      var s = Math.max(at, t.start) - t.start;
      var e = Math.min(end, t.end) - t.start;
      if (e <= s) return;
      var raw = t.node.nodeValue || '';
      var parent = t.node.parentNode;
      if (!parent) return;
      var mark = document.createElement('mark');
      mark.className = color === 'live' ? 'rd-hl rd-hl-live'
        : 'rd-hl c-' + (HL_COLORS[color] ? color : 'yellow');
      mark.textContent = raw.slice(s, e);
      t.node.nodeValue = raw.slice(0, s);
      parent.insertBefore(mark, t.node.nextSibling);
      if (e < raw.length) {
        parent.insertBefore(document.createTextNode(raw.slice(e)), mark.nextSibling);
      }
      last = mark;
    });
    return last;
  }

  function kindLabel(a) { return AnnoKit.kindLabel(a); }

  function updateAnnoCount() {
    var n = (RD.annos || []).length;
    var b = $('.rd-anno-n');
    if (b) b.textContent = n ? String(n) : '';
  }

  /* 批注编号：角标、抽屉、弹层共用一套（按页 + 创建顺序） */
  function annoNumbers() {
    var sorted = (RD.annos || []).slice().sort(function (a, b) {
      return (a.page || 0) - (b.page || 0) || (a.created || 0) - (b.created || 0);
    });
    var map = {};
    sorted.forEach(function (a, i) { map[a.id] = i + 1; });
    return map;
  }

  function annoTitle(a) {
    if (a.kind === 'qa') return a.question || '问答';
    if (a.comment) return a.comment;
    if (a.kind === 'excerpt') return '摘录';
    return '高亮';
  }

  /* 角标悬停提示：用 Markdown 渲染，公式才不是 $...$ 源码。
     原生 title 只能纯文本，所以换成自绘浮层（pointer-events: none，不挡点击）。 */
  var annoTip = null;

  function ensureAnnoTip() {
    if (annoTip) return annoTip;
    var el = document.createElement('div');
    el.className = 'rd-anno-tip hidden';
    document.body.appendChild(el);
    // 鼠标移到角标以外就收起：同时覆盖「角标被重渲染移除」导致的残留
    document.addEventListener('mouseover', function (e) {
      if (!(e.target && e.target.closest && e.target.closest('.rd-anno-dot'))) hideAnnoTip();
    });
    document.addEventListener('scroll', hideAnnoTip, true);
    annoTip = el;
    return el;
  }

  function hideAnnoTip() {
    if (annoTip) annoTip.classList.add('hidden');
  }

  function showAnnoTip(a, anchor) {
    var tip = ensureAnnoTip();
    var src = String(annoTitle(a) || '');
    var md = (typeof safeRenderMarkdown === 'function')
      ? safeRenderMarkdown(src) : escapeHtml(src);
    tip.innerHTML = '<div class="rd-anno-tip-head">' + kindLabel(a) + '</div>' +
      '<div class="rd-anno-tip-body">' + md + '</div>';
    tip.classList.remove('hidden');
    var w = tip.offsetWidth;
    var h = tip.offsetHeight;
    var r = anchor.getBoundingClientRect();
    var left = Math.max(8, Math.min(window.innerWidth - w - 8,
      r.left + r.width / 2 - w / 2));
    var top = r.top - h - 8;
    if (top < 8) top = Math.min(window.innerHeight - h - 8, r.bottom + 8);
    tip.style.left = left + 'px';
    tip.style.top = Math.max(8, top) + 'px';
  }

  function bindAnnoTip(dot, a) {
    dot.addEventListener('mouseenter', function () { showAnnoTip(a, dot); });
    dot.addEventListener('focus', function () { showAnnoTip(a, dot); });
    dot.addEventListener('blur', hideAnnoTip);
  }

  /* onlyId：译文回填后只重画那一段，避免整篇重扫 */
  function applyReaderAnnos(onlyId) {
    hideAnnoTip();                       // 角标会被重建，先把悬停提示收掉
    var ids = onlyId ? [onlyId] : Object.keys(RD.blockEls);
    var by = {};
    var no = annoNumbers();
    (RD.annos || []).forEach(function (a) {
      if (!a.block_id) return;
      (by[a.block_id] = by[a.block_id] || []).push(a);
    });
    ids.forEach(function (id) {
      var el = RD.blockEls[id];
      if (!el) return;
      clearBlockAnnos(el);
      var list = by[id] || [];
      if (!list.length) return;
      el.classList.add('has-anno');
      var edge = [];
      list.forEach(function (a) {
        var host = el.querySelector(a.side === 'dst' ? '.rd-dst' : '.rd-src') || el;
        var mark = a.quote ? highlightIn(host, a.quote, a.color) : null;
        var dot = document.createElement('button');
        dot.type = 'button';
        dot.className = 'rd-anno-dot';
        dot.textContent = String(no[a.id] || '');
        bindAnnoTip(dot, a);
        dot.onclick = function (e) {
          e.stopPropagation();
          e.preventDefault();
          showReaderAnno(list, dot);
        };
        if (mark) {
          // 数字角标贴在「高亮文字」右上角（正文行盒会自然绕开，不压字）
          mark.classList.add('rd-hl-dot');
          mark.appendChild(dot);
        } else {
          edge.push(dot);
        }
      });
      // 原文重排 / 跨节点找不到高亮：退回段落右上角，多个纵向错开
      edge.forEach(function (dot, i) {
        dot.classList.add('rd-anno-dot-edge');
        dot.style.top = (2 + i * 21) + 'px';
        el.appendChild(dot);
      });
    });
    // 译页覆盖层同步：保存 / 删除批注后立即生效（只重贴已渲染的页）
    Object.keys(RD.tblockEls || {}).forEach(function (p) { applyPageAnnos(Number(p)); });
    // 原页同步：默认视图就是原页，高亮 / 角标要直接画在 PDF 上
    Object.keys(RD.pages || {}).forEach(function (p) {
      var pst = RD.pages[p];
      if (pst && pst.rendered) paintPageAnnos(Number(p));
    });
    updateAnnoCount();
    if (!onlyId) renderAnnoDrawer();
  }

  var annoFilter = 'all';

  function toggleAnnoDrawer(force) {
    var d = $('.rd-anno-drawer');
    if (!d) return;
    var open = typeof force === 'boolean' ? force : d.classList.contains('hidden');
    if (open) showNav('annos');
    else if (RD.nav === 'annos') showNav('toc');
  }

  function renderAnnoDrawer() {
    var box = $('.rd-anno-list');
    if (!box) return;
    var no = annoNumbers();
    var list = (RD.annos || []).slice();
    if (annoFilter === 'qa') list = list.filter(function (a) { return a.kind === 'qa'; });
    else if (annoFilter !== 'all') list = list.filter(function (a) { return a.kind === annoFilter; });
    list.sort(function (a, b) {
      return (a.page || 0) - (b.page || 0) || (a.created || 0) - (b.created || 0);
    });
    if (!list.length) {
      box.innerHTML = '<div class="rd-anno-empty">还没有批注。选中文字后点「高亮 / 提问」。</div>';
      return;
    }
    box.innerHTML = list.map(function (a) {
      var title = a.kind === 'qa'
        ? ('Q：' + escapeHtml(a.question || ''))
        : (a.comment ? escapeHtml(a.comment.slice(0, 80)) : '高亮');
      return '<div class="rd-anno-row" data-id="' + escapeHtml(a.id) + '">' +
        '<b class="rd-anno-no">' + (no[a.id] || '') + '</b>' +
        '<div class="rd-anno-row-main">' +
          '<div class="rd-anno-row-meta">p.' + (a.page || '?') + ' · ' + kindLabel(a) + '</div>' +
          '<div class="rd-anno-row-q">' + title + '</div>' +
          (a.quote ? '<div class="rd-anno-row-quote">' + escapeHtml(a.quote.slice(0, 90)) + '</div>' : '') +
        '</div>' +
        '</div>';
    }).join('');
    Array.prototype.forEach.call(box.querySelectorAll('.rd-anno-row'), function (row) {
      row.onclick = function () { jumpToAnno(row.dataset.id); };
    });
  }

  async function jumpToAnno(id) {
    var a = (RD.annos || []).find(function (x) { return x.id === id; });
    if (!a || !a.block_id) return;
    // 原页视图：高亮 / 角标直接画在 PDF 上，定位到所在页即可，不切走
    if (RD.fileType === 'pdf' && RD.mode === 'pdf' && a.page) {
      goPage(Number(a.page));
      return;
    }
    // PDF 批注：当前在纯原文时，先切到译页（译文批注）或版式对照（原文批注）
    if (RD.fileType === 'pdf' && a.page && !RD.transOn) {
      setMode(a.side === 'dst' ? 'page' : 'page-dual');
    }
    // 译页模式：阅读流是隐藏的，直接翻页并闪一下覆盖层里的块
    if ((RD.mode === 'page' || RD.mode === 'page-dual') && a.page) {
      goPage(Number(a.page));
      ensureTransPages();
      queueTransRender(Number(a.page));
      var tries = 0;
      var flash = function () {
        var box = ((RD.tblockEls || {})[Number(a.page)] || {})[a.block_id];
        if (!box) {
          if (tries++ < 3) setTimeout(flash, 300);
          return;
        }
        box.scrollIntoView({ block: 'center', behavior: GM_SMOOTH });
        box.classList.add('rd-flash');
        setTimeout(function () { box.classList.remove('rd-flash'); }, 1200);
      };
      setTimeout(flash, 300);
      return;
    }
    if (!RD.transOn) setMode('orig');
    await ensureFlow();                 // 阅读流是按需构建的，先等它把这一段建出来
    var el = RD.blockEls[a.block_id];
    if (!el) { toast('这一段的批注暂时定位不到（文档可能已改动）'); return; }
    setTimeout(function () {
      el.scrollIntoView({ block: 'center', behavior: GM_SMOOTH });
      el.classList.add('rd-flash');
      setTimeout(function () { el.classList.remove('rd-flash'); }, 1200);
    }, 60);
  }

  var readerAnnoPop = null;

  function ensureReaderAnnoPop() {
    if (readerAnnoPop) return readerAnnoPop;
    var el = document.createElement('div');
    el.className = 'rd-anno-pop hidden';
    document.body.appendChild(el);
    el.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    document.addEventListener('mousedown', function (e) {
      if (el.classList.contains('hidden')) return;
      if (el.contains(e.target) || e.target.closest('.rd-anno-dot')) return;
      el.classList.add('hidden');
    });
    readerAnnoPop = el;
    return el;
  }

  function showReaderAnno(items, anchor) {
    hideAnnoTip();                       // 点开详情就收起悬停提示，避免两层叠着
    var pop = ensureReaderAnnoPop();
    var no = annoNumbers();
    pop.innerHTML = '<div class="rd-anno-head">本文批注 · ' + items.length + '</div>' +
      items.map(function (a) {
        var body = '';
        if (a.kind === 'qa') {
          body = '<div class="rd-anno-q">Q：' + escapeHtml(a.question || '这段内容讲了什么？') + '</div>' +
            '<div class="rd-anno-a">' + AnnoKit.bodyHtml(a.answer || '') + '</div>';
        } else if (a.comment) {
          body = '<div class="rd-anno-a">' + AnnoKit.bodyHtml(a.comment) + '</div>';
        }
        var canCopy = !!(a.answer || a.comment || a.quote);
        return '<div class="rd-anno-item" data-id="' + escapeHtml(a.id) + '">' +
          '<div class="rd-anno-kind"><b class="rd-anno-no">' + (no[a.id] || '') + '</b>' +
          'p.' + (a.page || '?') + ' · ' + kindLabel(a) + '</div>' +
          body +
          (a.quote ? '<div class="rd-anno-quote">' + AnnoKit.quoteHtml(a.quote, 120) + '</div>' : '') +
          '<div class="rd-anno-acts"><button data-cite>复制引用</button>' +
          (canCopy ? '<button data-copy>复制内容</button>' : '') +
          '<button data-del>删除</button></div></div>';
      }).join('');
    pop.classList.remove('hidden');
    var w = Math.min(440, window.innerWidth - 24);
    pop.style.width = w + 'px';
    var r = anchor.getBoundingClientRect();
    var h = pop.offsetHeight || 260;
    var left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left - w + 80));
    var top = r.bottom + 8;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 8);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
    Array.prototype.forEach.call(pop.querySelectorAll('.rd-anno-item'), function (row) {
      var id = row.dataset.id;
      var citeBtn = row.querySelector('[data-cite]');
      if (citeBtn) {
        citeBtn.onclick = function () {
          var a = (RD.annos || []).find(function (x) { return x.id === id; });
          var line = citationLine(a);
          if (line) AnnoKit.copy(line, '已复制引用');
        };
      }
      var copyBtn = row.querySelector('[data-copy]');
      if (copyBtn) {
        copyBtn.onclick = function () {
          var a = (RD.annos || []).find(function (x) { return x.id === id; });
          var text = a ? (a.answer || a.comment || a.quote || '') : '';
          if (text) AnnoKit.copy(text, '已复制');
        };
      }
      row.querySelector('[data-del]').onclick = async function () {
        if (!(await AnnoKit.confirmDelete())) return;
        var res = await AnnoKit.remove('reader', {
          session_id: sessionId(), path: RD.rel, id: id,
        });
        if (!res || !res.ok) { toast('删除失败'); return; }
        RD.annos = res.items || [];
        applyReaderAnnos();
        pop.classList.add('hidden');
        toast('批注已删除');
      };
    });
  }

  function wireSplitter(root) {
    var split = $('.rd-split', root);
    var left = $('.rd-left', root);
    var dragging = false;
    split.addEventListener('mousedown', function (e) {
      dragging = true;
      e.preventDefault();
      document.body.classList.add('rd-resizing');
      split.classList.add('on');
    });
    document.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      // e.clientX 是整窗坐标，要减掉左导航的宽度才是原页栏的宽度
      var body = $('.rd-body', root);
      var base = body ? body.getBoundingClientRect().left : 0;
      var max = Math.max(260, (body ? body.clientWidth : window.innerWidth) - 320);
      var w = Math.max(220, Math.min(max, e.clientX - base));
      left.style.width = w + 'px';
    });
    document.addEventListener('mouseup', function () {
      if (!dragging) return;
      dragging = false;
      split.classList.remove('on');
      document.body.classList.remove('rd-resizing');
      rerenderVisible();
    });
  }

  function onKey(e) {
    var root = instRoot;
    if (!root || root.classList.contains('hidden')) return;
    // 阅读器停靠在 IDE 编辑区后，左侧对话栏 / 笔记 / 活动栏都还能操作；
    // 只有焦点在阅读器里（或沉浸全屏）时才接管方向键、空格等快捷键。
    var inside = root.contains(e.target) || root.contains(document.activeElement)
      || (barEl && (barEl.contains(e.target) || barEl.contains(document.activeElement)));
    if (!inside && !root.classList.contains('rd-fullscreen')) return;
    if (e.key === 'Escape') {
      var ask = document.querySelector('.askkit');
      if (ask && !ask.classList.contains('hidden')) {
        e.preventDefault();
        if (window.AskKit) window.AskKit.close();
        return;
      }
      if (readerAnnoPop && !readerAnnoPop.classList.contains('hidden')) {
        e.preventDefault();
        readerAnnoPop.classList.add('hidden');
        return;
      }
      var zmenuEsc = $('.rd-zoommenu');
      if (zmenuEsc && !zmenuEsc.classList.contains('hidden')) {
        e.preventDefault();
        zmenuEsc.classList.add('hidden');
        return;
      }
      var more = $('.rd-more');
      if (more && !more.classList.contains('hidden')) {
        e.preventDefault();
        more.classList.add('hidden');
        return;
      }
      var setBox = $('.rd-settings');
      if (setBox && !setBox.classList.contains('hidden')) {
        e.preventDefault();
        toggleSettings(false);
        return;
      }
      var drawer = $('.rd-anno-drawer');
      if (drawer && !drawer.classList.contains('hidden')) {
        e.preventDefault();
        toggleAnnoDrawer(false);
        return;
      }
      var fbox = $('.rd-find');
      if (fbox && !fbox.classList.contains('hidden')) {
        e.preventDefault();
        toggleFind(false);
        return;
      }
      if (RD.live.on) {
        e.preventDefault();
        clearLive();
        return;
      }
      e.preventDefault();
      close();
      return;
    }
    if (e.target && /input|textarea/i.test(e.target.tagName)) return;
    // 查找 / 页码：在输入框里也允许（和浏览器习惯一致）
    if (e.ctrlKey || e.metaKey) {
      if (e.key === 'f' || e.key === 'F') { e.preventDefault(); e.stopPropagation(); toggleFind(true); return; }
      if (e.key === 'g' || e.key === 'G') {
        e.preventDefault();
        var pi = $('.rd-pageinput');
        if (pi) { pi.focus(); pi.select(); }
        return;
      }
    }
    if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); historyBack(); return; }
    if (e.ctrlKey || e.metaKey) {
      if (e.key === '=' || e.key === '+') { e.preventDefault(); bumpText(1); return; }
      if (e.key === '-') { e.preventDefault(); bumpText(-1); return; }
      if (e.key === '0') {
        e.preventDefault();
        setZoom(1);
        applyPrefs();
        return;
      }
    }
    if (e.altKey && e.key === '0') {
      e.preventDefault();
      setMode('pdf');
      return;
    }
    if (e.altKey && ['1', '2', '3'].indexOf(e.key) >= 0) {
      e.preventDefault();
      setMode({ '1': 'orig', '2': 'page', '3': 'page-dual' }[e.key]);
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      goPage(RD.cur + (e.key === 'ArrowRight' ? 1 : -1));
      return;
    }
    if (e.key === 'PageUp' || e.key === 'PageDown') {
      e.preventDefault();
      goPage(RD.cur + (e.key === 'PageDown' ? 1 : -1));
      return;
    }
    // 阅读快捷键（不在输入框里、且没有其它弹窗时才生效）
    if (!e.ctrlKey && !e.metaKey && !e.altKey && !document.querySelector('.modal:not(.hidden)')) {
      var k = e.key;
      if (k === 'j' || k === 'J') { e.preventDefault(); goPage(RD.cur + 1); return; }
      if (k === 'k' || k === 'K') { e.preventDefault(); goPage(RD.cur - 1); return; }
      if (k === ' ') { e.preventDefault(); goPage(RD.cur + (e.shiftKey ? -1 : 1)); return; }
      if (k === 'Home') { e.preventDefault(); goPage(1); return; }
      if (k === 'End') { e.preventDefault(); goPage(RD.doc ? RD.doc.parsed_pages : 1); return; }
      if (k === '+' || k === '=') {
        e.preventDefault();
        if (RD.fileType === 'pdf' && RD.mode !== 'orig') zoomStep(1);
        return;
      }
      if (k === '-') {
        e.preventDefault();
        if (RD.fileType === 'pdf' && RD.mode !== 'orig') zoomStep(-1);
        return;
      }
      if (k === '0') {
        e.preventDefault();
        if (RD.fileType === 'pdf' && RD.mode !== 'orig') setZoomMode('width');
        return;
      }
    }
    if (e.key === 'o' || e.key === 'O') {
      e.preventDefault();
      var lt = $('.rd-left-toggle');
      if (lt) lt.click();
    }
  }

  function updatePageInd() {
    var input = $('.rd-pageinput');
    var totalEl = $('.rd-pagetotal');
    var total = (RD.doc && (RD.doc.parsed_pages || RD.doc.pages)) || 1;
    if (totalEl) totalEl.textContent = '/ ' + total;
    if (input) {
      input.max = String(total);
      if (document.activeElement !== input) input.value = String(RD.cur);
    }
  }

  function updateProgress() {
    var bar = $('.rd-progress i');
    var n = RD.totalBlocks || 0;
    if (bar) bar.style.width = (n ? Math.min(100, RD.doneBlocks / n * 100) : 0) + '%';
    updatePageInd();
    updateStat();
  }

  /* 版式模式不建阅读流，翻译进度要单独按 doc.blocks 统计 */
  var syncStatTimer = 0;
  function syncTransStats() {
    if (RD.flowBuilt || !RD.doc) return;
    var total = 0, done = 0;
    (RD.doc.blocks || []).forEach(function (b) {
      if (!b || (b.kind !== 'text' && b.kind !== 'list' && b.kind !== 'heading')) return;
      if (!String(b.text || '').trim()) return;
      total++;
      if (String((RD.translations || {})[b.id] || '').trim()) done++;
    });
    RD.totalBlocks = total;
    RD.doneBlocks = done;
    updateProgress();
  }

  function scheduleSyncStats() {
    if (RD.flowBuilt) return;
    clearTimeout(syncStatTimer);
    syncStatTimer = setTimeout(syncTransStats, 120);
  }

  function refreshTransBtns() {
    var busy = !!RD.streaming;
    rdQA('[data-act="page"], [data-act="all"]', instRoot).forEach(function (b) {
      // 不要用 disabled：翻译期间按钮变灰会让人以为界面卡死。保持可点，只显示转圈。
      b.classList.toggle('busy', busy);
    });
  }

  /* ------------------------------------------------------------ 打开 / 关闭 */

  async function startOcr() {
    if (!RD.rel || RD.ocrBusy) return;
    var btn = $('.rd-more [data-act="ocr"]');
    RD.ocrBusy = true;
    if (btn) {
      btn.disabled = true;
      var sp = btn.querySelector('span');
      if (sp) sp.textContent = '识别中…';
    }
    toast('正在识别扫描页文字，可能需要几十秒…');
    try {
      await open(RD.rel, { ocr: true, force: true });
      if (RD.ocrUsed && RD.ocrUsed.length) toast('已识别 ' + RD.ocrUsed.length + ' 页扫描件', 'ok');
      else toast('没有识别出可用文字（可检查视觉模型配置）', 'error');
    } finally {
      RD.ocrBusy = false;
      var b2 = $('.rd-more [data-act="ocr"]');
      if (b2) {
        b2.disabled = false;
        var sp2 = b2.querySelector('span');
        if (sp2) sp2.textContent = '识别扫描页';
      }
    }
  }

  async function open(rel, opts) {
    opts = opts || {};
    var seq = ++OPEN_SEQ;
    if (RD.pdf) { try { RD.pdf.destroy(); } catch (e) { /* 忽略 */ } RD.pdf = null; }
    if (RD.stream) { try { RD.stream.abort(); } catch (e) { /* 忽略 */ } RD.stream = null; }
    var root = ensureRoot();
    mountReaderHost(root, root.classList.contains('rd-fullscreen'));
    root.classList.remove('hidden');
    if (typeof ideSyncSurface === 'function') ideSyncSurface();
    var ocrBtn0 = $('.rd-more [data-act="ocr"]', root);
    if (ocrBtn0) { ocrBtn0.classList.add('hidden'); ocrBtn0.disabled = false; }
    // 新文档默认展开目录；窄布局下 ResizeObserver 会再自动收起。
    root._rdNavPinned = false;
    root._rdNavAutoCollapsed = false;
    if (root.classList.contains('rd-nav-hidden')) toggleReaderNav(false, 'auto');
    try { root.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
    var oldFail = root.querySelector('.rd-open-fail');
    if (oldFail) oldFail.remove();
    // 场景化护眼：打开阅读器时按配置决定是否临时切到柔和暖色
    if (typeof refreshEyeCare === 'function') refreshEyeCare();
    if (typeof gmPageIn === 'function') {
      gmPageIn(root.querySelector('.rd-card') || root);
    }
    $('.rd-loading', root).classList.remove('hidden');
    rdQ('.rd-name', root).textContent = String(rel || '').replace(/^@upload\//, '');
    $('.rd-flow', root).innerHTML = '';
    $('.rd-pages', root).innerHTML = '';
    $('.rd-tpages', root).innerHTML = '';
    $('.rd-tpages', root).classList.add('hidden');
    RD.doc = null; RD.rel = rel; RD.pages = {}; RD.tpages = {}; RD.tpagesBuilt = '';
    RD.blockEls = {}; RD.blockById = {}; RD.tblockEls = {}; RD.cur = 1;
    RD.transOn = false;
    RD.docMeta = null;
    RD.pending = new Set(); RD.requested = new Set();
    RD.totalBlocks = 0; RD.doneBlocks = 0; RD.skipped = 0;
    RD.translations = {};
    RD.ocrUsed = [];
    RD.allRequested = false;
    RD.streaming = false;
    RD.job = null;
    RD.zoomMode = ['width', 'page', 'actual', 'custom'].indexOf(prefs.zoomMode) >= 0 ? prefs.zoomMode : 'actual';
    RD.zoom = RD.zoomMode === 'custom' ? clampZoom(prefs.zoom) : 1;
    RD.history = [];
    RD.flowBuilt = false;
    RD.flowBuilding = null;
    RENDER.gen++;                 // 作废上一个文档的在途渲染
    RENDER.queue.length = 0;
    clearLive();
    var findBox = $('.rd-find', root);
    if (findBox) findBox.classList.add('hidden');
    FIND.q = ''; FIND.items = []; FIND.idx = -1; FIND.total = 0;
    FIND.seq = (FIND.seq || 0) + 1;     // 作废旧文档的在途全文查找
    var thBox = $('.rd-thumbs', root);
    if (thBox) thBox.classList.add('hidden');
    var thInner = $('.rd-thumbs-inner', root);
    if (thInner) { thInner.innerHTML = ''; thInner.dataset.doc = ''; }
    RD.thumbs = {}; RD.thumbOrder = [];
    refreshTransBtns();
    applyPrefs();
    var setBox = $('.rd-settings', root);
    if (setBox) setBox.classList.add('hidden');
    hideMore();
    var tocBox = $('.rd-toc', root);
    if (tocBox) tocBox.innerHTML = '';
    showNav('toc');
    setMode('pdf');          // 文档打开前先只渲染原页，拿到块数据后再切默认视图
    try {
      var r = await api('/api/reader/open', {
        session_id: sessionId(), path: rel, lang: 'zh',
        force: !!(opts.force || opts.ocr), ocr: !!opts.ocr,
      });
      if (seq !== OPEN_SEQ) return;
      if (!r || !r.ok) throw new Error((r && r.error) || '打不开这个文档');
      RD.doc = r;
      RD.fileType = r.file_type || 'pdf';
      RD.formulaAI = r.formula_ai !== false;
      RD.annos = r.annotations || [];
      RD.docMeta = r.document || null;
      RD.ocrUsed = r.ocr_used || [];
      var ocrBtn = $('.rd-more [data-act="ocr"]', root);
      if (ocrBtn) ocrBtn.classList.toggle('hidden', !((r.scan_pages || []).length));
      root.classList.toggle('rd-docmode', RD.fileType !== 'pdf');
      rdQ('.rd-name', root).textContent = r.name;    // 页数在页码徽标里，标题不再重复
      if (RD.fileType === 'pdf') {
        var pdfOk = await loadPdf(seq);
        if (!pdfOk || seq !== OPEN_SEQ) return;
        buildPages();
        buildTransPages();
      }
      buildToc();
      applyTranslations(r.translations || {});
      updateProgress();
      $('.rd-loading', root).classList.add('hidden');
      if (RD.fileType === 'pdf') {
        setMode('pdf');                 // 每次打开都落在原页；翻译只由用户显式触发
        applyReaderAnnos();
        restorePos();
      } else {
        setMode('orig');                // Word / PPT：没有原页图像，直接看原文阅读流
        applyReaderAnnos();
        restorePos();
        ensureFlow();
      }
    } catch (e) {
      if (seq !== OPEN_SEQ) return;
      $('.rd-loading', root).classList.add('hidden');
      // 失败不要直接收起阅读器：保留外壳，给出原因和重试入口
      var body = root.querySelector('.rd-body');
      if (body) {
        var fail = document.createElement('div');
        fail.className = 'rd-open-fail';
        fail.innerHTML = '<div class="rd-open-fail-title">打开失败</div>'
          + '<div class="rd-open-fail-sub">' + escapeHtml(String(e.message || e)) + '</div>'
          + '<button type="button" class="rd-btn primary rd-open-retry">重试</button>';
        body.appendChild(fail);
        var retry = fail.querySelector('.rd-open-retry');
        if (retry) retry.onclick = function () { open(rel, opts); };
      }
      toast('打开失败：' + (e.message || e), 'error');
    }
  }

  async function loadPdf(seq) {
    if (seq != null && seq !== OPEN_SEQ) return false;
    if (!RD.pdfjs) {
      const assetUrl = (p) => (typeof window.__gmAssetUrl === 'function' ? window.__gmAssetUrl(p) : p);
      RD.pdfjs = await import(assetUrl('/static/vendor/pdfjs/pdf.min.mjs'));
      RD.pdfjs.GlobalWorkerOptions.workerSrc = assetUrl('/static/vendor/pdfjs/pdf.worker.min.mjs');
      if (seq != null && seq !== OPEN_SEQ) return false;
    }
    var res = await fetch('/api/reader/file', {
      method: 'POST', headers: rdAuthHeaders(),
      body: JSON.stringify({ session_id: sessionId(), path: RD.rel }),
    });
    if (seq != null && seq !== OPEN_SEQ) return false;
    if (!res.ok) throw new Error('读取 PDF 失败（HTTP ' + res.status + '）');
    var buf = await res.arrayBuffer();
    if (seq != null && seq !== OPEN_SEQ) return false;
    var pdf = await RD.pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
    if (seq != null && seq !== OPEN_SEQ) {
      try { pdf.destroy(); } catch (e) { /* 忽略 */ }
      return false;
    }
    if (RD.pdf) { try { RD.pdf.destroy(); } catch (e) { /* 忽略 */ } }
    RD.pdf = pdf;
    return true;
  }

  function close() {
    var root = instRoot;
    OPEN_SEQ += 1;             // 关闭阅读器时作废在途 open()
    if (!root || root.classList.contains('hidden')) return;
    if (immersiveOn()) {
      // Esc 关闭阅读器时也要退出系统全屏，否则窗口会停在无标题栏状态
      toggleFullscreen(false);
    }
    savePos();
    if (RD.stream) { try { RD.stream.abort(); } catch (e) { /* 忽略 */ } RD.stream = null; }
    if (RD.job) {
      fetch('/api/reader/cancel', {
        method: 'POST', headers: rdAuthHeaders(),
        body: JSON.stringify({ session_id: sessionId(), job_id: RD.job }),
      }).catch(function () { /* 忽略 */ });
      RD.job = null;
    }
    RD.streaming = false;
    RENDER.gen++;                     // 取消在途渲染
    RENDER.queue.length = 0;
    Object.keys(RD.pages).forEach(function (n) { releasePage(RD.pages[n]); });
    if (pageObserver) { try { pageObserver.disconnect(); } catch (e) { /* 忽略 */ } pageObserver = null; }
    if (THUMB.observer) { try { THUMB.observer.disconnect(); } catch (e) { /* 忽略 */ } THUMB.observer = null; }
    clearLive();
    Object.keys(RD.crops).forEach(function (k) { URL.revokeObjectURL(RD.crops[k]); });
    RD.crops = {};
    Object.keys(RD.thumbs).forEach(function (k) {
      try { RD.thumbs[k].width = 0; RD.thumbs[k].height = 0; } catch (e) { /* 忽略 */ }
    });
    RD.thumbs = {}; RD.thumbOrder = [];
    if (RD.pdf) { try { RD.pdf.destroy(); } catch (e) { /* 忽略 */ } RD.pdf = null; }
    root.classList.add('hidden');
    restoreIdeChatWidth(root);
    restoreIdeSide(root);
    root.classList.remove('rd-in-editor', 'rd-in-main', 'rd-in-body');
    var idePanel = document.getElementById('ide-panel');
    if (idePanel) idePanel.classList.toggle('rd-reading', !!document.querySelector('.rd-root.rd-in-editor:not(.hidden)'));
    if (typeof ideSyncSurface === 'function') ideSyncSurface();
    // 读器关闭后撤销「阅读时自动护眼」，回到用户手动档位或夜间档
    if (typeof refreshEyeCare === 'function') refreshEyeCare();
    var setBox = $('.rd-settings', root);
    if (setBox) setBox.classList.add('hidden');
    hideMore();
    // 只收起属于本文档（或未标记文档）的问答浮层，避免关一侧阅读器把另一侧的问答关掉
    if (window.AskKit && (!window.AskKit.current || !window.AskKit.current.scope
      || window.AskKit.current.scope === 'doc:' + RD.rel)) {
      window.AskKit.close();
    }
    document.body.classList.remove('rd-resizing');
  }

  /* ------------------------------------------------------------ 左：原页
   *
   * 性能约定（1000 页基线）：
   *   · 页面 div 只放占位尺寸，canvas / 文本层 / 高亮层只在「可视 ±2 页」存在；
   *   · 离屏超过 6 页就 releasePage()：取消渲染、清空 canvas、卸载文本层、page.cleanup()；
   *   · 渲染走单飞队列（同时 2 个），缩放/拖分栏时整代作废（RENDER.gen），不排队旧任务；
   *   · PageIndex 只存 pt 坐标，缩放不需要重建，只在 paint 时乘 scale。
   */

  function buildPages() {
    var host = $('.rd-pages');
    var frag = document.createDocumentFragment();
    var n = (RD.doc && RD.doc.parsed_pages) || 0;
    for (var i = 1; i <= n; i++) {
      var size = pageSize(i);
      var el = document.createElement('div');
      el.className = 'rd-page loading';
      el.dataset.page = String(i);
      el.style.aspectRatio = size.w + ' / ' + size.h;
      var cv = document.createElement('canvas');
      cv.className = 'rd-canvas';
      var hl = document.createElement('div');
      hl.className = 'rd-hl-layer';
      var ano = document.createElement('div');
      ano.className = 'rd-anno-layer';
      var tx = document.createElement('div');
      tx.className = 'rd-text-layer';
      el.appendChild(cv);
      el.appendChild(hl);
      el.appendChild(ano);
      el.appendChild(tx);
      el.onclick = function () {
        // 拖选文字时 mouseup 之后浏览器还会补一个 click：别让它把左栏滚回页首
        var s = window.getSelection();
        if (s && !s.isCollapsed) return;
        goPage(Number(this.dataset.page));
      };
      frag.appendChild(el);
      RD.pages[i] = {
        el: el, canvas: cv, hlEl: hl, anoEl: ano, textEl: tx,
        rendered: false, rendering: false, task: null,
        page: null, tc: null, index: null, scale: 0, fail: 0,
        baseW: size.w, baseH: size.h,
      };
    }
    host.appendChild(frag);
    observePages();
    markActivePage();
  }

  /* ---------------- 版式译页（原页 + 按 block.rect 内嵌译文） ---------------- */

  var tpageObserver = null;

  function buildTransPages() {
    if (!RD.doc || RD.fileType !== 'pdf') return;
    var host = $('.rd-tpages');
    if (!host) return;
    host.innerHTML = '';
    RD.tpages = {};
    RD.tblockEls = {};
    var n = RD.doc.parsed_pages || 0;
    var frag = document.createDocumentFragment();
    for (var i = 1; i <= n; i++) {
      var size = pageSize(i);
      var el = document.createElement('div');
      el.className = 'rd-tpage loading';
      el.dataset.page = String(i);
      el.style.aspectRatio = size.w + ' / ' + size.h;
      var cv = document.createElement('canvas');
      cv.className = 'rd-tcanvas';
      var layer = document.createElement('div');
      layer.className = 'rd-tlayer';
      el.appendChild(cv);
      el.appendChild(layer);
      frag.appendChild(el);
      RD.tpages[i] = { el: el, canvas: cv, layer: layer, rendered: false,
                       rendering: false, page: null, task: null, fail: 0, scale: 0,
                       baseW: size.w, baseH: size.h };
    }
    host.appendChild(frag);
    RD.tpagesBuilt = RD.doc.key || RD.rel;
    observeTransPages();
  }

  function observeTransPages() {
    if (tpageObserver) tpageObserver.disconnect();
    var rootEl = $('.rd-right');
    if (!rootEl) return;
    tpageObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        var no = Number(en.target.dataset.page);
        queueTransRender(no);
        if (no < ((RD.doc && RD.doc.parsed_pages) || 0)) queueTransRender(no + 1);
      });
    }, { root: rootEl, rootMargin: '600px 0px' });
    Object.keys(RD.tpages).forEach(function (n) { tpageObserver.observe(RD.tpages[n].el); });
  }

  function ensureTransPages() {
    if (!RD.doc || RD.fileType !== 'pdf') return;
    if (RD.tpagesBuilt !== (RD.doc.key || RD.rel)) buildTransPages();
    var host = $('.rd-tpages');
    if (host) host.classList.remove('hidden');
    applyPageBoxes();
    // 重新显示译页时，已渲染且已有缓存的页面补一次覆盖层（隐藏期间到达的译文不会触发可见渲染）。
    visibleTransPages().forEach(function (n) {
      var s = RD.tpages[n];
      if (s && s.rendered) renderTransOverlay(n);
    });
    queueTransRender(RD.cur);
  }

  function queueTransRender(no, force) {
    var st = RD.tpages[no];
    if (!st || st.rendering) return;
    if (st.rendered && !force) {
      // 之前按旧 zoom 渲染过的页（离屏期间缩放过）：滚入视野时必须按当前比例重画，
      // 否则位图被拉宽 + 覆盖层 transform 仍在，会表现为「新页面译文整体错位」。
      var curScale = currentScale();
      if (!st.scale || Math.abs(st.scale - curScale) < 0.001) return;
      force = true;
    }
    for (var i = 0; i < TRENDER.queue.length; i++) {
      var job = TRENDER.queue[i];
      if (job && job.no === no) {
        if (force) job.force = true;
        return;
      }
    }
    TRENDER.queue.push({ no: no, force: !!force });
    pumpTransQueue();
  }

  function pumpTransQueue() {
    var right = $('.rd-right');
    if (!right || !right.clientWidth) return;       // 还在原页模式：等切换后再渲染
    while (TRENDER.running < 2 && TRENDER.queue.length) {
      var job = TRENDER.queue.shift();
      var no = job.no;
      var force = !!job.force;
      var st = RD.tpages[no];
      if (!st || st.rendering || (st.rendered && !force)) continue;
      TRENDER.running++;
      renderTransPage(no, force).then(function () {}, function () {}).then(function () {
        TRENDER.running--;
        pumpTransQueue();
      });
    }
  }

  /* 缩放几何与操作：见 reader/zoom.js（通过 RDR 别名调用） */

  async function renderTransPage(no, force) {
    var st = RD.tpages[no];
    var right = $('.rd-right');
    if (!st || st.rendering || !RD.pdf || !right || !right.clientWidth) return;
    if (st.rendered && !force) return;
    st.rendering = true;
    var gen = TRENDER.gen;
    var ok = false;
    try {
      var page = st.page || await RD.pdf.getPage(no);
      if (gen !== TRENDER.gen || RD.tpages[no] !== st) return;
      st.page = page;
      // 与原页共用同一个绝对 zoom：左右栏同宽同比例，切换视图不跳大小
      var scale = ACTUAL_SCALE * RD.zoom;
      var dpr = Math.min(2, window.devicePixelRatio || 1);
      var vp = page.getViewport({ scale: scale * dpr });
      var cap = 4096;
      if (vp.width > cap || vp.height > cap) {
        dpr *= cap / Math.max(vp.width, vp.height);
        vp = page.getViewport({ scale: scale * dpr });
      }
      // 先画到新 canvas，成功后再替换：缩放重画期间旧画面保留，不闪白
      var prev = st.canvas;
      var cv = (st.rendered && prev && prev.parentNode) ? document.createElement('canvas') : prev;
      if (cv !== prev) cv.className = 'rd-tcanvas';
      cv.width = Math.max(1, Math.floor(vp.width));
      cv.height = Math.max(1, Math.floor(vp.height));
      // CSS 宽高交给 .rd-tpage canvas { width:100%; height:auto }，页面 div 宽度由 zoom 控制
      var task = page.render({ canvasContext: cv.getContext('2d'), viewport: vp });
      st.task = task;
      await task.promise;
      st.task = null;
      if (gen !== TRENDER.gen || RD.tpages[no] !== st) return;
      if (cv !== prev && prev.parentNode) {
        prev.parentNode.replaceChild(cv, prev);
        st.canvas = cv;
      }
      var cssW = pageCssWidthOf(st.baseW);
      st.el.style.aspectRatio = '';
      st.el.style.width = cssW + 'px';
      st.scale = scale;
      st.rendered = true;
      st.fail = 0;
      ok = true;
      st.el.classList.remove('loading');
      applyLayerScale(st, 1);
      renderTransOverlay(no);
      releaseFarTransPages(no);
    } catch (e) {
      if (e && e.name === 'RenderingCancelledException') return;
      st.fail = (st.fail || 0) + 1;
    } finally {
      st.rendering = false;
      var target = currentScale();
      var staleScale = st.rendered && Math.abs((st.scale || 0) - target) > 0.001;
      if (!ok) {
        if (gen !== TRENDER.gen) {
          if ((!st.rendered || staleScale) && visibleTransPages().indexOf(no) >= 0) {
            queueTransRender(no, true);
          }
        } else if (!st.rendered && (st.fail || 0) < 4) {
          setTimeout(function () { queueTransRender(no); }, 120 * (st.fail || 1));
        } else if (st.rendered && staleScale && (st.fail || 0) < 4) {
          setTimeout(function () { queueTransRender(no, true); }, 160 * (st.fail || 1));
        }
      } else if (st.rendered && staleScale) {
        if (visibleTransPages().indexOf(no) >= 0) queueTransRender(no, true);
      }
    }
  }

  function releaseFarTransPages(cur) {
    Object.keys(RD.tpages).forEach(function (n) {
      var st = RD.tpages[n];
      if (!st || !st.rendered || Math.abs(Number(n) - cur) <= 6) return;
      st.rendered = false;
      st.scale = 0;
      st.canvas.width = 1;
      st.canvas.height = 1;
      st.layer.innerHTML = '';
      applyLayerScale(st, 1);
      st.el.classList.add('loading');
    });
  }

  /* 译页布局：版式计算在 /static/transpage.js（纯函数可单测）。
     这里只负责把「本页所有 block.parts」收集成渲染项，并给出版面障碍物。 */
  function pageTransGeo(pageNo) {
    var all = [], obstacles = [];
    var blocks = (RD.doc && RD.doc.blocks) || [];
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      if (!b) continue;
      var solid = b.kind === 'figure' || b.kind === 'formula' || b.kind === 'table';
      var parts = b.parts || [];
      var hit = false;
      for (var j = 0; j < parts.length; j++) {
        var p = parts[j];
        if (!p || Number(p.page) !== Number(pageNo) || !p.rect || p.rect.length !== 4) continue;
        all.push(p.rect);
        if (solid) obstacles.push(p.rect);
        hit = true;
      }
      if (!hit && Number(b.page) === Number(pageNo) && b.rect && b.rect.length === 4) {
        all.push(b.rect);
        if (solid) obstacles.push(b.rect);
      }
    }
    return { all: all, obstacles: obstacles };
  }

  /* 全篇正文行距（PDF pt）：译页字号以它为基准，避免逐块拟合导致同页字号忽大忽小。
     只取多行正文块的中位数；行数被高估时（同一行切成多段）用字高反推真实行数。
     结果缓存在 doc 上：切页 / 重排都复用。 */
  function docBodyLead() {
    var doc = RD.doc;
    if (!doc) return 0;
    if (doc._bodyLead != null) return doc._bodyLead;
    var leads = [];
    (doc.blocks || []).forEach(function (b) {
      if (!b || (b.kind !== 'text' && b.kind !== 'list')) return;
      if (!b.rect || b.rect.length !== 4) return;
      var n = Number(b.lines) || 0;
      if (n < 2) return;
      var h = b.rect[3] - b.rect[1];
      var glyph = Number(b.size) || 0;
      if (glyph > 0 && h / n < glyph * 1.6) {
        n = Math.max(1, Math.round(h / (glyph * 2.2)));
      }
      if (n < 2) return;
      var lead = h / n;
      if (lead > 2 && lead < 60) leads.push(lead);
    });
    leads.sort(function (a, b) { return a - b; });
    doc._bodyLead = leads.length ? leads[Math.floor(leads.length / 2)] : 0;
    return doc._bodyLead;
  }

  function renderTransOverlay(pageNo) {
    var st = RD.tpages[pageNo];
    if (!st || !st.rendered || !window.RDTransPage) return;
    if (!st.el || !st.el.clientWidth) return;
    // 覆盖层以当前 CSS 宽度重新排版；同时清掉缩放预览可能留下的 layer transform，
    // 避免新译文被旧比例再放大一次（表现为整页译文错位 / 字号变大）。
    st.el.style.width = pageCssWidthOf(st.baseW) + 'px';
    applyLayerScale(st, 1);
    if (st.scale && Math.abs(st.scale - currentScale()) > 0.001) queueTransRender(pageNo, true);
    var blocks = (RD.doc && RD.doc.blocks) || [];
    var trs = RD.translations || {};
    var items = [];
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      if (!b || (b.kind !== 'text' && b.kind !== 'list' && b.kind !== 'heading')) continue;
      var tr = trs[b.id];
      if (!tr || !String(tr).trim()) continue;
      var rect = null;
      var parts = b.parts || [];
      for (var j = 0; j < parts.length; j++) {
        if (Number(parts[j].page) === Number(pageNo)) { rect = parts[j].rect; break; }
      }
      if (!rect && Number(b.page) === Number(pageNo)) rect = b.rect;
      if (!rect) continue;
      RD.blockById[b.id] = b;
      // 遮盖用 cover_rect（含字形的 descent），排版仍用 rect：
      // 否则基线以下的逗号 / 括号会露成一排小黑点。
      var cover = (Number(b.page) === Number(pageNo)
        && b.cover_rect && b.cover_rect.length === 4) ? b.cover_rect : rect;
      items.push({ block: b, rect: rect, cover: cover, text: tr });
    }
    if (!items.length) { st.layer.innerHTML = ''; RD.tblockEls[pageNo] = {}; return; }
    var geo = pageTransGeo(pageNo);
    RD.tblockEls[pageNo] = {};
    window.RDTransPage.render(st.layer, {
      pageNo: pageNo, size: pageSize(pageNo), canvas: st.canvas,
      items: items, obstacles: geo.obstacles, pageRects: geo.all,
      bodyLead: docBodyLead(),
      formatInline: formatInline,
      onReady: function (els) {
        RD.tblockEls[pageNo] = els || {};
        applyPageAnnos(pageNo);
        markTransOverflow(pageNo);
      },
    });
  }

  /* 译页放不下时 transpage 会标 data-overflow；这里补一个「展开 / 收起」入口，
     不再静默裁切，也不无限压字号。 */
  function markTransOverflow(pageNo) {
    var boxes = (RD.tblockEls || {})[pageNo] || {};
    Object.keys(boxes).forEach(function (id) {
      var box = boxes[id];
      if (!box || box.dataset.overflow !== '1' || box.querySelector('.rd-ov-btn')) return;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rd-ov-btn';
      btn.textContent = '展开';
      btn.title = '这一块译文超出原段高度，展开查看完整译文';
      btn.onclick = function (e) {
        e.stopPropagation();
        e.preventDefault();
        var open = box.classList.toggle('rd-ov-open');
        btn.textContent = open ? '收起' : '展开';
      };
      box.appendChild(btn);
    });
  }

  /* 译页模式的批注：把高亮/角标贴到覆盖层文字上。
     原文侧（side=src）在译页没有可高亮的文本层，只挂角标。 */
  function applyPageAnnos(pageNo) {
    var boxes = (RD.tblockEls || {})[pageNo];
    if (!boxes) return;
    var by = {};
    var no = annoNumbers();
    (RD.annos || []).forEach(function (a) {
      if (!a.block_id || Number(a.page) !== Number(pageNo)) return;
      (by[a.block_id] = by[a.block_id] || []).push(a);
    });
    Object.keys(boxes).forEach(function (id) {
      var box = boxes[id];
      if (!box) return;
      var textEl = box.querySelector('.rd-ttext');
      clearBlockAnnos(box);        // 角标/高亮都挂在 box 内，统一清一次
      var list = by[id] || [];
      if (!list.length) return;
      box.classList.add('has-anno');
      var edge = [];
      list.forEach(function (a) {
        var host = a.side === 'dst' ? textEl : null;
        var mark = (host && a.quote) ? highlightIn(host, a.quote, a.color) : null;
        var dot = document.createElement('button');
        dot.type = 'button';
        dot.className = 'rd-anno-dot';
        dot.textContent = String(no[a.id] || '');
        bindAnnoTip(dot, a);
        dot.onclick = function (e) {
          e.stopPropagation();
          e.preventDefault();
          showReaderAnno(list, dot);
        };
        if (mark) {
          mark.classList.add('rd-hl-dot');
          mark.appendChild(dot);
        } else {
          edge.push(dot);
        }
      });
      edge.forEach(function (dot, i) {
        dot.classList.add('rd-anno-dot-edge');
        dot.style.top = (2 + i * 21) + 'px';
        box.appendChild(dot);
      });
    });
  }

  /* 原页（PDF 左栏）批注：独立于联动高亮层，画高亮矩形 + 数字角标。
     坐标与联动高亮一致：文本索引是 pt 坐标，乘 st.scale 得到页内 CSS px。 */
  function pageAnnoDot(a, nums, list) {
    var dot = document.createElement('button');
    dot.type = 'button';
    dot.className = 'rd-anno-dot rd-page-dot';
    dot.textContent = String(nums[a.id] || '');
    bindAnnoTip(dot, a);
    dot.onclick = function (e) {
      e.stopPropagation();
      e.preventDefault();
      showReaderAnno(list, dot);
    };
    return dot;
  }

  async function paintPageAnnos(no) {
    var st = RD.pages[no];
    if (!st || !st.anoEl) return;
    var seq = st.anoSeq = (st.anoSeq || 0) + 1;
    st.anoEl.innerHTML = '';
    var list = (RD.annos || []).filter(function (a) {
      return a && a.block_id && Number(a.page) === Number(no);
    });
    if (!list.length || !st.rendered || !st.scale) return;  // 渲染完成后再由 renderPage 调用
    var idx = await ensureTextData(no);
    if (st.anoSeq !== seq || RD.pages[no] !== st || !st.rendered || !st.scale) return;
    st.anoEl.innerHTML = '';
    var scale = st.scale;
    var nums = annoNumbers();
    var group = {};
    list.forEach(function (a) { (group[a.block_id] = group[a.block_id] || []).push(a); });
    Object.keys(group).forEach(function (id) {
      var items = group[id];
      var b = blockOf(id);
      var br = (b && b.rect && b.rect.length === 4) ? b.rect : null;
      items.forEach(function (a, i) {
        var rects = (idx && a.quote) ? findRectsInIndex(idx, a.quote, id) : null;
        var dot = pageAnnoDot(a, nums, items);
        if (rects && rects.length) {
          rects.forEach(function (r, k) {
            var box = document.createElement('div');
            box.className = 'rd-page-hl c-' + (a.color || 'yellow');
            box.style.left = (r.x * scale) + 'px';
            box.style.top = (r.y * scale) + 'px';
            box.style.width = Math.max(1, r.w * scale) + 'px';
            box.style.height = Math.max(1, r.h * scale) + 'px';
            st.anoEl.appendChild(box);
            if (k === rects.length - 1) {
              dot.style.left = ((r.x + r.w) * scale - 6) + 'px';
              dot.style.top = (r.y * scale - 8) + 'px';
              st.anoEl.appendChild(dot);
            }
          });
        } else {
          // 对不上文本层（扫描页 / 旋转页 / 页眉）：退到段落右上角，没段落就靠页顶堆叠
          dot.style.left = (br ? br[2] * scale - 14 : 6) + 'px';
          dot.style.top = (br ? br[1] * scale : 6 + i * 20) + 'px';
          st.anoEl.appendChild(dot);
        }
      });
    });
  }

  function scheduleTransOverlay(pageNo) {
    var st = RD.tpages[pageNo];
    if (!st || !st.rendered) return;
    clearTimeout(TRENDER.timers[pageNo]);
    TRENDER.timers[pageNo] = setTimeout(function () { renderTransOverlay(pageNo); }, 80);
  }

  function visibleTransPages() {
    var right = $('.rd-right');
    var out = [];
    if (!right || !right.clientWidth) return out;
    var top = right.scrollTop, bottom = top + right.clientHeight;
    Object.keys(RD.tpages).forEach(function (n) {
      var st = RD.tpages[n];
      var y = st.el.offsetTop;
      if (y < bottom + 900 && y + st.el.offsetHeight > top - 900) out.push(Number(n));
    });
    return out;
  }

  function rerenderTransVisible() {
    TRENDER.gen++;
    TRENDER.queue.length = 0;
    var target = currentScale();
    Object.keys(RD.tpages).forEach(function (n) {
      var st = RD.tpages[n];
      if (!st) return;
      if (st.rendered && Math.abs((st.scale || 0) - target) < 0.001) return;
      if (st.task) { try { st.task.cancel(); } catch (e) { /* 忽略 */ } }
    });
    visibleTransPages().forEach(function (n) {
      var st = RD.tpages[n];
      if (!st) return;
      if (st.rendered && Math.abs((st.scale || 0) - target) < 0.001) return;
      if (!st.rendering) queueTransRender(n, true);
    });
  }

  var pageObserver = null;
  function observePages() {
    if (pageObserver) pageObserver.disconnect();
    pageObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        var no = Number(en.target.dataset.page);
        queueRender(no);
        // 预取下一页，滚动时更跟手
        if (no < (RD.doc && RD.doc.parsed_pages || 0)) queueRender(no + 1);
      });
    }, { root: $('.rd-left'), rootMargin: '800px 0px' });
    Object.keys(RD.pages).forEach(function (n) { pageObserver.observe(RD.pages[n].el); });
  }

  function queueRender(no, force) {
    var st = RD.pages[no];
    if (!st || st.rendering) return;
    if (st.rendered && !force) return;
    for (var i = 0; i < RENDER.queue.length; i++) {
      var job = RENDER.queue[i];
      if (job && job.no === no) {
        if (force) job.force = true;
        return;
      }
    }
    RENDER.queue.push({ no: no, force: !!force });
    pumpRender();
  }

  function pumpRender() {
    while (RENDER.active < RENDER.max && RENDER.queue.length) {
      var job = RENDER.queue.shift();
      var no = job.no;
      var force = !!job.force;
      var st = RD.pages[no];
      if (!st || st.rendering || (st.rendered && !force)) continue;
      RENDER.active++;
      // 两个分支都要回减：renderPage 万一意外 reject 时不回减，active 会永久卡在 max，
      // 之后所有页都停在骨架屏（只能关掉阅读器重开）。
      renderPage(no, force).then(function () {
        RENDER.active--;
        pumpRender();
      }, function () {
        RENDER.active--;
        pumpRender();
      });
    }
  }

  /* 二维矩阵相乘（[a,b,c,d,e,f]），等价 pdf.js 的 Util.transform */
  function mul(m1, m2) {
    return [
      m1[0] * m2[0] + m1[2] * m2[1],
      m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3],
      m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
      m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
    ];
  }

  /* 归一化字符索引（pt 坐标，与缩放无关）：norm 里第 i 个字符对应 chars[i] */
  function makeIndex(tc, baseVp) {
    var norm = '', chars = [], rotated = false;
    (tc.items || []).forEach(function (item) {
      if (!item.str) return;
      var tx = mul(baseVp.transform, item.transform);
      if (Math.abs(Math.atan2(tx[1], tx[0])) > 0.01) rotated = true;
      var h = Math.hypot(tx[2], tx[3]);
      var left = tx[4], top = tx[5] - h;
      var w = Number(item.width) || 0;
      var n = item.str.length;
      var step = n ? w / n : 0;
      for (var i = 0; i < n; i++) {
        var ch = item.str.charAt(i);
        if (/[\s\u200b-\u200d\ufeff\u00ad]/.test(ch)) continue;
        var low = ch.toLowerCase();     // 小写可能变长（如 'İ'），norm 与 chars 必须逐字符对齐
        for (var j = 0; j < low.length; j++) {
          chars.push({ x: left + step * i, y: top, w: step, h: h });
          norm += low.charAt(j);
        }
      }
    });
    return { norm: norm, chars: chars, rotated: rotated };
  }

  async function ensureTextData(no) {
    var st = RD.pages[no];
    if (!st) return null;
    if (st.index) return st.index;
    if (!RD.pdf) return null;
    try {
      if (!st.page) st.page = await RD.pdf.getPage(no);
      if (!st.tc) st.tc = await st.page.getTextContent();
      if (!st.index) st.index = makeIndex(st.tc, st.page.getViewport({ scale: 1 }));
      return st.index;
    } catch (e) {
      return null;
    }
  }

  /* 把透明文字铺到画布上：位置/字号来自 pdf.js，宽度按 item.width 做 scaleX 对齐 */
  function buildTextLayerDom(no) {
    var st = RD.pages[no];
    if (!st || !st.tc || !st.scale || !st.page) return;
    var vp = st.page.getViewport({ scale: st.scale });
    var items = st.tc.items || [];
    var styles = st.tc.styles || {};
    var frag = document.createDocumentFragment();
    var spans = [];
    items.forEach(function (item) {
      if (!item.str) return;
      var tx = mul(vp.transform, item.transform);
      var h = Math.hypot(tx[2], tx[3]);
      if (!h) return;
      var span = document.createElement('span');
      span.textContent = item.str;
      span.style.left = tx[4] + 'px';
      span.style.top = (tx[5] - h) + 'px';
      span.style.fontSize = h + 'px';
      var fam = (styles[item.fontName] || {}).fontFamily;
      if (fam) span.style.fontFamily = fam;
      frag.appendChild(span);
      spans.push({ span: span, want: (Number(item.width) || 0) * st.scale });
    });
    st.textEl.innerHTML = '';
    st.textEl.appendChild(frag);
    // offsetWidth 会强制一次布局：只在本页可见时调用，代价可控
    spans.forEach(function (it) {
      var got = it.span.offsetWidth || 0;
      if (it.want > 0 && got > 1 && Math.abs(it.want - got) > 0.6) {
        it.span.style.transform = 'scaleX(' + (it.want / got) + ')';
      }
    });
  }

  function releasePage(st) {
    if (!st) return;
    if (st.task) { try { st.task.cancel(); } catch (e) { /* 忽略 */ } st.task = null; }
    st.rendered = false;
    st.scale = 0;
    try { st.canvas.width = 0; st.canvas.height = 0; } catch (e) { /* 忽略 */ }
    if (st.textEl) st.textEl.innerHTML = '';
    if (st.hlEl) st.hlEl.innerHTML = '';
    if (st.anoEl) { st.anoSeq = (st.anoSeq || 0) + 1; st.anoEl.innerHTML = ''; }
    applyLayerScale(st, 1);
    st.el.classList.add('loading');
    st.el.style.aspectRatio = (st.baseW || 595) + ' / ' + (st.baseH || 842);
    st.el.style.width = pageCssWidthOf(st.baseW) + 'px';   // 保持当前缩放下的占位宽度
    try { if (st.page) st.page.cleanup(); } catch (e) { /* 忽略 */ }
    st.page = null;               // 文本索引 / tc 由 releaseFarPages 按距离回收，回来时 ensureTextData 重建
  }

  function releaseFarPages(center) {
    Object.keys(RD.pages).forEach(function (k) {
      var n = Number(k);
      var d = Math.abs(n - center);
      var st = RD.pages[n];
      if (!st) return;
      if (d > 6 && st.rendered) releasePage(st);
      // norm + chars 是「每字符一个对象」：1000 页文档全留着会到几百 MB，
      // 离得足够远就丢掉；联动 / 查找需要时会经 ensureTextData 重新提取。
      if (d > 12 && (st.index || st.tc)) { st.index = null; st.tc = null; }
    });
  }

  async function renderPage(no, force) {
    var st = RD.pages[no];
    if (!st || st.rendering || !RD.pdf) return;
    if (st.rendered && !force) return;
    var left = $('.rd-left');
    if (!left || !left.clientWidth) return;
    st.rendering = true;
    var gen = RENDER.gen;
    var ok = false;
    try {
      var page = st.page || await RD.pdf.getPage(no);
      if (gen !== RENDER.gen || RD.pages[no] !== st) return;
      st.page = page;
      // 与译页共用同一个绝对 zoom（100% = 96dpi 实际大小）
      var scale = ACTUAL_SCALE * RD.zoom;
      var dpr = Math.min(2, window.devicePixelRatio || 1);
      var vp = page.getViewport({ scale: scale * dpr });
      // 单页像素上限：超大页别把显存吃穿
      var cap = 4096;
      if (vp.width > cap || vp.height > cap) {
        var k = cap / Math.max(vp.width, vp.height);
        dpr *= k;
        vp = page.getViewport({ scale: scale * dpr });
      }
      // 先画到新 canvas，成功后再替换：缩放重画期间旧画面以 CSS 拉伸保留，不闪白
      var prev = st.canvas;
      var cv = (st.rendered && prev && prev.parentNode) ? document.createElement('canvas') : prev;
      if (cv !== prev) cv.className = 'rd-canvas';
      cv.width = Math.max(1, Math.floor(vp.width));
      cv.height = Math.max(1, Math.floor(vp.height));
      var task = page.render({ canvasContext: cv.getContext('2d'), viewport: vp });
      st.task = task;
      await task.promise;
      st.task = null;
      if (gen !== RENDER.gen || RD.pages[no] !== st) return;
      if (cv !== prev && prev.parentNode) {
        prev.parentNode.replaceChild(cv, prev);
        st.canvas = cv;
      }
      st.el.style.aspectRatio = '';
      st.el.style.width = pageCssWidthOf(st.baseW) + 'px';
      st.fail = 0;
      st.scale = scale;
      st.rendered = true;
      ok = true;
      applyLayerScale(st, 1);
      st.el.classList.remove('loading');
      await ensureTextData(no);
      if (gen !== RENDER.gen || !st.rendered) return;
      buildTextLayerDom(no);
      paintLivePage(no);
      paintPageAnnos(no);
      releaseFarPages(no);
    } catch (e) {
      // 上一轮被取消的渲染可能还占着同一块 canvas（pdf.js 会直接抛错）。
      // 计数后延迟重试，避免页面永远停在骨架。
      if (e && e.name === 'RenderingCancelledException') return;
      st.fail = (st.fail || 0) + 1;
    } finally {
      st.rendering = false;
      var target = currentScale();
      var staleScale = st.rendered && Math.abs((st.scale || 0) - target) > 0.001;
      if (!ok) {
        if (gen !== RENDER.gen) {
          var lv = $('.rd-left');
          if ((!st.rendered || staleScale) && lv && lv.clientWidth
              && visiblePages().indexOf(no) >= 0) {
            queueRender(no, true);
          }
        } else if (!st.rendered && (st.fail || 0) < 4) {
          setTimeout(function () { queueRender(no); }, 80 * (st.fail || 1));
        } else if (st.rendered && staleScale && (st.fail || 0) < 4) {
          setTimeout(function () { queueRender(no, true); }, 160 * (st.fail || 1));
        }
      } else if (st.rendered && staleScale) {
        if (visiblePages().indexOf(no) >= 0) queueRender(no, true);
      }
    }
  }

  function visiblePages() {
    var left = $('.rd-left');
    var out = [];
    if (!left || !left.clientWidth) return out;
    var top = left.scrollTop, bottom = top + left.clientHeight;
    Object.keys(RD.pages).forEach(function (n) {
      var st = RD.pages[n];
      var y = st.el.offsetTop;
      if (y < bottom + 800 && y + st.el.offsetHeight > top - 800) out.push(Number(n));
    });
    return out;
  }

  function rerenderVisible() {
    RENDER.gen++;                    // 作废在途渲染
    RENDER.queue.length = 0;
    var target = currentScale();
    visiblePages().forEach(function (n) {
      var st = RD.pages[n];
      if (!st) return;
      // 位图比例已经是当前 zoom：不需要重画（切模式 / 拖分栏时页面尺寸不变）
      if (st.rendered && Math.abs((st.scale || 0) - target) < 0.001) return;
      if (st.task) { try { st.task.cancel(); } catch (e) { /* 忽略 */ } }
      if (!st.rendering) queueRender(n, true);
    });
  }

  /* 栏宽变化（窗口 / 导航 / 停靠）：适配模式重算 zoom 并同步页面宽度，
     锚点保持在视口中心；防抖后只重画比例不匹配的可视页。 */
  function resizePages(opts) {
    clearTimeout(RENDER.timer);
    if (RD.pdf && RD.fileType === 'pdf' && RD.doc) {
      var anchors = captureZoomAnchor();
      var changed = false;
      if (RD.zoomMode === 'width' || RD.zoomMode === 'page') {
        var next = fitZoom(RD.zoomMode);
        if (Math.abs(next - RD.zoom) > 0.0005) { RD.zoom = next; changed = true; }
      }
      applyPrefs();
      if (changed) applyPageBoxes();
      restoreAnchors(anchors);
    }
    RENDER.timer = setTimeout(function () {
      if (!RD.pdf || RD.fileType !== 'pdf') return;
      var left = $('.rd-left');
      if (!left || !left.clientWidth) {           // 左栏被隐藏时不要按 0 宽渲染
        if (RD.mode === 'page') rerenderTransVisible();
        return;
      }
      rerenderVisible();
      if (RD.mode === 'page' || RD.mode === 'page-dual') rerenderTransVisible();
    }, opts && opts.delay != null ? opts.delay : 120);
  }

  function onLeftScroll() {
    if (RD.leftRaf) return;
    RD.leftRaf = requestAnimationFrame(function () {
      RD.leftRaf = 0;
      var left = $('.rd-left');
      if (!left) return;
      var top = left.scrollTop + 60;
      var best = RD.cur, bestD = 1e9;
      Object.keys(RD.pages).forEach(function (n) {
        var d = Math.abs(RD.pages[n].el.offsetTop - top);
        if (d < bestD) { bestD = d; best = Number(n); }
      });
      if (best !== RD.cur) {
        RD.cur = best;
        markActivePage();
        updatePageInd();
        rdEnsurePages([best]);
        notePos(best);
      }
      savePosSoon();      // 原页模式下只有左栏在滚，位置也要记下来
    });
  }

  function markActivePage() {
    Object.keys(RD.pages).forEach(function (n) {
      RD.pages[n].el.classList.toggle('on', Number(n) === RD.cur);
    });
    markThumbActive();
    markTocActive();
  }

  /* ---------------- 联动高亮（仅临时，不落库） ----------------
     先画 block 级矩形保证 <16ms 有反馈，再异步用 PageIndex 精修到字符级。 */
  function liveRectOfBlock(blockId) {
    var b = blockOf(blockId);
    if (!b || !b.rect || b.rect.length !== 4) return [];
    return [{ x: b.rect[0], y: b.rect[1], w: b.rect[2] - b.rect[0], h: b.rect[3] - b.rect[1] }];
  }

  function rectsForRange(idx, start, end) {
    var rects = [], cur = null;
    for (var i = start; i < end && i < idx.chars.length; i++) {
      var c = idx.chars[i];
      if (cur && Math.abs(c.y - cur.y) < c.h * 0.6 && c.x <= cur.x + cur.w + 1.5) {
        cur.w = Math.max(cur.x + cur.w, c.x + c.w) - cur.x;
        cur.h = Math.max(cur.h, c.h);
      } else {
        cur = { x: c.x, y: c.y, w: c.w, h: c.h };
        rects.push(cur);
      }
    }
    return rects;
  }

  /* 在页索引里找 quote 的所有命中，用 block 的位置消歧（重复页眉/常见词） */
  function findRectsInIndex(idx, quote, blockId) {
    if (!idx || idx.rotated) return null;
    var q = normStr(quote);
    if (q.length < 2) return null;
    var hits = [], pos = idx.norm.indexOf(q);
    while (pos >= 0 && hits.length < 40) {
      hits.push(pos);
      pos = idx.norm.indexOf(q, pos + 1);
    }
    if (!hits.length) return null;
    var best = hits[0];
    if (hits.length > 1) {
      var b = blockOf(blockId);
      if (b && b.rect) {
        var bestD = Infinity;
        hits.forEach(function (p) {
          var c = idx.chars[p];
          if (!c) return;
          var d = Math.abs(c.y - b.rect[1]) + Math.abs(c.x - b.rect[0]) * 0.2;
          if (d < bestD) { bestD = d; best = p; }
        });
      }
    }
    return rectsForRange(idx, best, best + q.length);
  }

  function paintLivePage(no) {
    var st = RD.pages[no];
    if (!st || !st.hlEl) return;
    st.hlEl.innerHTML = '';
    var live = RD.live;
    if (!live.on || live.page !== no || !st.scale) return;
    var scale = st.scale;
    live.rects.forEach(function (r) {
      var d = document.createElement('div');
      d.className = 'rd-live-rect';
      d.style.left = (r.x * scale) + 'px';
      d.style.top = (r.y * scale) + 'px';
      d.style.width = Math.max(1, r.w * scale) + 'px';
      d.style.height = Math.max(1, r.h * scale) + 'px';
      st.hlEl.appendChild(d);
    });
  }

  function clearLive() {
    RD.live.on = false;
    RD.live.page = 0;
    RD.live.rects = [];
    RD.live.blockId = '';
    RD.live.quote = '';
    Object.keys(RD.pages).forEach(function (n) {
      var st = RD.pages[n];
      if (st && st.hlEl) st.hlEl.innerHTML = '';
    });
    Array.prototype.forEach.call(instRoot.querySelectorAll('mark.rd-hl-live'), function (m) {
      // 旧联动的 mark 正好压在当前选区上时先留着：拆节点会把选区弄丢
      var s = window.getSelection();
      if (s && !s.isCollapsed && s.rangeCount) {
        try { if (s.getRangeAt(0).intersectsNode(m)) return; } catch (e) { /* 忽略 */ }
      }
      var p = m.parentNode;
      if (!p) return;
      while (m.firstChild) p.insertBefore(m.firstChild, m);
      p.removeChild(m);
      p.normalize();
    });
  }

  function liveToPage(page, rects, blockId, quote) {
    clearLive();
    RD.live.on = true;
    RD.live.page = page;
    RD.live.rects = rects || [];
    RD.live.blockId = blockId || '';
    RD.live.quote = quote || '';
    paintLivePage(page);
  }

  /* 在阅读流里给 quote 套一层临时高亮（复用 highlightIn，用 'live' 这个特殊色名） */
  function paintLiveFlow(blockId, quote) {
    var el = RD.blockEls[blockId];
    if (!el || !quote) return;
    var host = el.querySelector('.rd-src');
    if (!host || host.offsetParent === null) return;   // 只看译文时 src 是隐藏的
    // 选区就在这段原文里时不要再套 mark：DOM 一变浏览器立刻丢掉选区，
    // selectionchange 会把刚弹出来的浮层关掉（原生选区本身已经是高亮）。
    var s = window.getSelection();
    if (s && !s.isCollapsed && s.rangeCount
      && host.contains(s.getRangeAt(0).commonAncestorContainer)) return;
    highlightIn(host, quote, 'live');
  }

  function scrollFlowToBlock(blockId) {
    var el = RD.blockEls[blockId];
    var flow = $('.rd-right');
    if (!el || !flow) return;
    flow.scrollTo({ top: Math.max(0, el.offsetTop - 80), behavior: GM_SMOOTH });
  }

  /* 右 → 左：先块级，再异步精修字符级 */
  function liveFromBlock(page, blockId, quote) {
    if (!page || !quote) return;
    liveToPage(page, liveRectOfBlock(blockId), blockId, quote);
    paintLiveFlow(blockId, quote);
    scrollFlowToBlock(blockId);
    var want = quote;
    ensureTextData(page).then(function (idx) {
      if (!RD.live.on || RD.live.page !== page || RD.live.quote !== want) return;
      var rr = findRectsInIndex(idx, want, blockId);
      if (!rr || !rr.length) return;
      RD.live.rects = rr;
      paintLivePage(page);
    });
  }

  /* 左 → 右：左栏选区先按页定位，再找包含这段文字的 block */
  function findBlockForQuote(no, quote) {
    var q = normStr(quote);
    if (!q) return null;
    var list = (RD.doc && RD.doc.blocks) || [];
    var best = null, bestScore = 0;
    list.forEach(function (b) {
      if (b.page !== no || !b.text) return;
      var nb = normStr(b.text);
      if (!nb) return;
      if (nb.indexOf(q) >= 0) { best = b; bestScore = 1e9; return; }
      var head = q.slice(0, 10), tail = q.slice(-10);
      var sc = 0;
      if (head && nb.indexOf(head) >= 0) sc += head.length;
      if (tail && nb.indexOf(tail) >= 0) sc += tail.length;
      if (sc > bestScore) { bestScore = sc; best = b; }
    });
    return best;
  }

  /* 按几何位置找同一页上最近的块（x / y 是 PDF pt 坐标） */
  function findBlockNear(no, x, y) {
    var list = (RD.doc && RD.doc.blocks) || [];
    var best = null, bestD = Infinity;
    list.forEach(function (b) {
      if (b.page !== no || !b.rect || b.rect.length !== 4) return;
      var dx = Math.max(b.rect[0] - x, 0, x - b.rect[2]);
      var dy = Math.max(b.rect[1] - y, 0, y - b.rect[3]);
      var d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = b; }
    });
    return best;
  }

  function linkFromFlowSelection() {
    if (RD.fileType !== 'pdf' || !sel.page || !sel.text) return;
    // 译文侧选中的是译文，左栏 PDF 里只有原文：用块原文去定位 / 高亮
    var b = blockOf(sel.blockId);
    var quote = (sel.side === 'dst' && b && b.text) ? String(b.text) : sel.text;
    liveFromBlock(sel.page, sel.blockId, quote);
  }

  /* 左 → 右：原页选区按 block 定位，先画块级矩形，再异步精修到字符级 */
  function linkToFlow(no, quote, b) {
    if (RD.fileType !== 'pdf' || !no || !quote) return;
    liveToPage(no, b ? liveRectOfBlock(b.id) : [], b ? b.id : '', quote);
    if (b) {
      paintLiveFlow(b.id, quote);
      scrollFlowToBlock(b.id);
    }
    var want = quote;
    ensureTextData(no).then(function (idx) {
      if (!RD.live.on || RD.live.page !== no || RD.live.quote !== want) return;
      var rr = findRectsInIndex(idx, want, b ? b.id : '');
      if (!rr || !rr.length) return;
      RD.live.rects = rr;
      paintLivePage(no);
    });
  }

  /* 右 → 左：译页 / 译文划词，用对应块的原文在左栏找位置（原文可能为空，只画块级） */
  function linkToLeftPage(no, blockId, quote) {
    if (RD.fileType !== 'pdf' || !no) return;
    var q = String(quote || '');
    liveToPage(no, liveRectOfBlock(blockId), blockId, q);
    if (!q) return;
    ensureTextData(no).then(function (idx) {
      if (!RD.live.on || RD.live.page !== no || RD.live.quote !== q) return;
      var rr = findRectsInIndex(idx, q, blockId);
      if (!rr || !rr.length) return;
      RD.live.rects = rr;
      paintLivePage(no);
    });
  }

  /* ---------------- 阅读位置历史（Alt+← 回退） ---------------- */
  function notePos(page) {
    if (!page) return;
    var h = RD.history;
    if (h[h.length - 1] === page) return;
    h.push(page);
    if (h.length > 20) h.shift();
  }

  function historyBack() {
    var h = RD.history;
    if (h.length < 2) return;
    h.pop();                       // 当前页
    var p = h.pop();
    if (p) goPage(p);
  }

  /* 全文查找 / 缩略图：见 reader/find.js、reader/thumbs.js（通过 RDR 别名调用） */

  /* ------------------------------------------------------------ 右：阅读流 */

  /* 阅读流按页分块构建：1000 页 / 2.7 万段的文档不会把主线程一次卡死。
     默认「原页」模式根本不需要它，所以 open() 不再直接构建，切到原文/双语时再建。 */
  function ensureFlow() {
    if (RD.flowBuilt) return Promise.resolve();
    if (RD.flowBuilding) return RD.flowBuilding;
    RD.flowBuilding = renderFlow().finally(function () { RD.flowBuilding = null; });
    return RD.flowBuilding;
  }

  async function renderFlow() {
    var flow = $('.rd-flow');
    flow.innerHTML = '';
    RD.blockById = {};
    RD.blockEls = {};
    RD.totalBlocks = 0;
    RD.doneBlocks = 0;
    var byPage = {};
    (RD.doc.blocks || []).forEach(function (b) {
      (byPage[b.page] = byPage[b.page] || []).push(b);
    });
    var scan = {};
    (RD.doc.scan_pages || []).forEach(function (p) { scan[p] = 1; });
    var pages = RD.doc.parsed_pages || 0;
    var statEl = $('.rd-stat');

    function addMark(host, page) {
      var m = document.createElement('div');
      m.className = 'rd-mark';
      m.dataset.page = String(page);
      m.innerHTML = '<span>第 ' + page + ' 页</span>';
      host.appendChild(m);
    }

    function addBlock(host, b) {
      var el;
      if (b.kind === 'figure' || b.kind === 'formula') {
        el = document.createElement('figure');
        el.className = 'rd-fig' + (b.kind === 'formula' ? ' rd-eq' : '');
        var img = document.createElement('img');
        img.alt = b.kind === 'formula' ? '公式' : '图表';
        // 占位 1x1 透明图：懒加载完成前不显示浏览器的破图图标
        img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
        img.dataset.cropPage = String(b.page);
        img.dataset.cropRect = (b.rect || []).join(',');
        el.appendChild(img);
        el.onclick = function () {
          if (el.classList.contains('ai')) return;   // 已转成 LaTeX，不需要放大截图
          el.classList.toggle('zoom');
        };
      } else if (b.kind === 'ref' || b.kind === 'table' || b.kind === 'meta') {
        // 参考文献 / 表格 / 作者单位：只显示原文，不翻译
        el = document.createElement('div');
        el.className = 'rd-block rd-raw' +
          (b.kind === 'ref' ? ' rd-ref' : '') +
          (b.kind === 'table' ? ' rd-table' : '') +
          (b.kind === 'meta' ? ' rd-meta' : '');
        var ref = document.createElement('div');
        ref.className = 'rd-src';
        ref.textContent = b.text || '';
        el.appendChild(ref);
      } else {
        el = document.createElement('div');
        el.className = 'rd-block rd-raw' +
          (b.kind === 'heading' ? ' rd-head' : '') +
          (b.kind === 'list' ? ' rd-list' : '') +
          (b.role ? ' rd-' + b.role : '');
        if (b.indent) el.style.setProperty('--rd-indent', String(b.indent));
        var src = document.createElement('div');
        src.className = 'rd-src';
        src.textContent = b.text || '';
        var dst = document.createElement('div');
        dst.className = 'rd-dst';
        el.appendChild(src);
        el.appendChild(dst);
        el.onclick = function () {
          if (el.dataset.state === 'fail') { translate([Number(el.dataset.page)]); return; }
          el.classList.toggle('show-src');
        };
      }
      el.id = 'rd-' + gid + '-b-' + b.id;
      el.dataset.id = b.id;
      el.dataset.page = String(b.page);
      if (b.level) el.dataset.level = String(b.level);
      var plain = b.kind !== 'figure' && b.kind !== 'formula' && b.kind !== 'ref'
        && b.kind !== 'table' && b.kind !== 'meta';
      if (plain) el.dataset.state = 'pending';
      if ((b.kind === 'text' || b.kind === 'list') && b.cite_ids && b.cite_ids.length) {
        var cites = document.createElement('div');
        cites.className = 'rd-cites';
        b.cite_ids.slice(0, 8).forEach(function (cid) {
          var entry = refEntryById(cid);
          if (!entry) return;
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'rd-cite';
          btn.title = String(entry.title || entry.raw || '').slice(0, 200);
          btn.textContent = refLabel(entry) || '引用';
          btn.onclick = function (e) { e.stopPropagation(); openRefEntry(cid); };
          cites.appendChild(btn);
        });
        if (cites.children.length) el.appendChild(cites);
      }
      host.appendChild(el);
      RD.blockEls[b.id] = el;
      RD.blockById[b.id] = b;
      if (plain && (b.text || '').trim()) RD.totalBlocks++;
    }

    for (var p = 1; p <= pages; p++) {
      var holder = document.createElement('div');
      holder.className = 'rd-pageflow';
      holder.dataset.page = String(p);
      addMark(holder, p);
      var list = byPage[p] || [];
      if (!list.length) {
        if (scan[p]) {
          var note = document.createElement('div');
          note.className = 'rd-scan';
          note.textContent = '这一页没有可提取的文字层，请在左侧原页阅读。';
          holder.appendChild(note);
        }
      } else {
        list.forEach(function (b) { addBlock(holder, b); });
      }
      flow.appendChild(holder);
      if (p % 20 === 0) {
        if (statEl && !RD.streaming) statEl.textContent = '正在排版阅读流 ' + p + '/' + pages;
        await new Promise(function (res) { setTimeout(res, 0); });
      }
    }
    observeCrops();
    RD.flowBuilt = true;
    if (RD.translations && Object.keys(RD.translations).length) applyTranslations(RD.translations);
    if ((RD.annos || []).length) applyReaderAnnos();
    updateProgress();
    scrollFlowToPage(RD.cur, false);
  }

  function scrollFlowToPage(page, smooth) {
    var flow = $('.rd-right');
    var mark = flow && flow.querySelector('.rd-mark[data-page="' + page + '"]');
    if (mark) {
      flow.scrollTo({ top: Math.max(0, mark.offsetTop - 8), behavior: smooth === false ? 'auto' : 'smooth' });
    }
  }

  var cropObserver = null;
  function observeCrops() {
    if (cropObserver) cropObserver.disconnect();
    cropObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) loadCrop(en.target);
      });
    }, { root: $('.rd-right'), rootMargin: '500px 0px' });
    Array.prototype.forEach.call(instRoot.querySelectorAll('.rd-fig img'), function (img) {
      cropObserver.observe(img);
    });
  }

  async function loadCrop(img) {
    if (img.dataset.loaded) return;
    img.dataset.loaded = '1';
    var page = Number(img.dataset.cropPage);
    var rect = (img.dataset.cropRect || '').split(',').map(Number);
    if (rect.length !== 4) return;
    var key = RD.doc.key + ':' + page + ':' + rect.join(',');
    if (RD.crops[key]) { img.src = RD.crops[key]; maybeFormula(img); return; }
    try {
      var res = await fetch('/api/reader/crop', {
        method: 'POST', headers: rdAuthHeaders(),
        body: JSON.stringify({ session_id: sessionId(), path: RD.rel, page: page, rect: rect }),
      });
      if (!res.ok) throw new Error('crop');
      var url = URL.createObjectURL(await res.blob());
      RD.crops[key] = url;
      img.src = url;
      maybeFormula(img);
    } catch (e) {
      img.closest('.rd-fig').classList.add('failed');
    }
  }

  /* 公式识别：裁图 → 视觉模型 → LaTeX → KaTeX 渲染；失败就保留图片 */
  function maybeFormula(img) {
    var fig = img.closest('.rd-fig');
    if (!fig || !fig.classList.contains('rd-eq')) return;
    if (!prefs.formula || RD.formulaAI === false) return;
    if (fig.dataset.ai) return;
    fig.dataset.ai = 'busy';
    RD.aiChain = (RD.aiChain || Promise.resolve()).then(function () {
      return recognizeFormula(fig);
    }).catch(function () { /* 单张失败不影响后续 */ });
  }

  function recognizeFormula(fig) {
    var img = fig.querySelector('img');
    if (!img) return Promise.resolve();
    var page = Number(img.dataset.cropPage);
    var rect = (img.dataset.cropRect || '').split(',').map(Number);
    if (rect.length !== 4) return Promise.resolve();
    return api('/api/reader/formula', {
      session_id: sessionId(), path: RD.rel, page: page, rect: rect,
    }).then(function (r) {
      if (!r || !r.ok || !r.latex) { fig.dataset.ai = 'fail'; return; }
      renderLatex(fig, r.latex);
    }).catch(function () { fig.dataset.ai = 'fail'; });
  }

  function renderLatex(fig, latex) {
    var span = fig.querySelector('.rd-katex');
    if (!span) {
      span = document.createElement('span');
      span.className = 'rd-katex';
      fig.appendChild(span);
    }
    if (window.katex) {
      try {
        // throwOnError=true：坏 LaTeX 直接抛错，保留截图；否则 KaTeX 会输出红色错误文本
        katex.render(latex, span, { displayMode: true, throwOnError: true, strict: false });
        if (span.querySelector('.katex-error')) throw new Error('katex-error');
        fig.dataset.latex = latex;
        fig.dataset.ai = 'done';
        fig.classList.add('ai');
        return;
      } catch (e) {
        span.textContent = '';
        fig.classList.remove('ai');    // 之前识别成功过：撤掉替代层，图片重新显示
        fig.dataset.ai = 'fail';       // 识别结果不可用：保留裁图，不显示红色错误
        return;
      }
    }
    var n = Number(fig.dataset.katexTry || 0);
    if (n > 12) { fig.dataset.ai = 'fail'; return; }
    fig.dataset.katexTry = n + 1;
    setTimeout(function () { renderLatex(fig, latex); }, 300);
  }

  var tScrollRaf = 0;
  function onTransScroll() {
    if (RD.jumpTarget || tScrollRaf) return;
    tScrollRaf = requestAnimationFrame(function () {
      tScrollRaf = 0;
      var right = $('.rd-right');
      if (!right) return;
      var top = right.scrollTop + 60;
      var best = RD.cur, bestD = 1e9;
      Object.keys(RD.tpages).forEach(function (n) {
        var d = Math.abs(RD.tpages[n].el.offsetTop - top);
        if (d < bestD) { bestD = d; best = Number(n); }
      });
      if (best !== RD.cur) {
        RD.cur = best;
        markActivePage();
        updatePageInd();
        notePos(best);
        rdEnsurePages([best]);
        if (RD.mode === 'page-dual') {
          var left = $('.rd-left');
          var st = RD.pages[best];
          if (left && st && Date.now() > (RD.leftManualUntil || 0)) {
            left.scrollTo({ top: Math.max(0, st.el.offsetTop - 12), behavior: GM_SMOOTH });
          }
        }
      }
      savePosSoon();
    });
  }

  function onFlowScroll() {
    if (RD.mode === 'page' || RD.mode === 'page-dual') { onTransScroll(); return; }
    if (RD.jumpTarget) return;       // 程序化翻页动画中，别被中间帧改回旧页
    var flow = $('.rd-right');
    var top = flow.scrollTop + 80;
    var marks = flow.querySelectorAll('.rd-mark');
    var page = 1;
    for (var i = 0; i < marks.length; i++) {
      if (marks[i].offsetTop <= top) page = Number(marks[i].dataset.page);
      else break;
    }
    if (page !== RD.cur) {
      RD.cur = page;
      markActivePage();
      updatePageInd();
      notePos(page);
      var st = RD.pages[page];
      if (st) {
        var left = $('.rd-left');
        var y = st.el.offsetTop;
        // 用户刚手动滚过左栏就先别抢它
        if (Date.now() > (RD.leftManualUntil || 0) &&
            (y < left.scrollTop || y + st.el.offsetHeight > left.scrollTop + left.clientHeight)) {
          left.scrollTo({ top: Math.max(0, y - 12), behavior: GM_SMOOTH });
        }
      }
      rdEnsurePages([page]);
    }
    savePosSoon();
  }

  function goPage(n) {
    if (!RD.doc) return;
    n = Math.max(1, Math.min(RD.doc.parsed_pages, n));
    RD.cur = n;
    RD.jumpTarget = n;
    notePos(n);
    markActivePage();
    updatePageInd();
    var flow = $('.rd-right');
    if (RD.mode === 'page' || RD.mode === 'page-dual') {
      var tp = RD.tpages[n];
      if (tp) flow.scrollTo({ top: Math.max(0, tp.el.offsetTop - 8), behavior: GM_SMOOTH });
    } else {
      var mark = flow.querySelector('.rd-mark[data-page="' + n + '"]');
      if (mark) flow.scrollTo({ top: mark.offsetTop - 8, behavior: GM_SMOOTH });
    }
    rdEnsurePages([n]);
    if (RD.fileType === 'pdf') {
      var st = RD.pages[n];
      if (st) $('.rd-left').scrollTo({ top: Math.max(0, st.el.offsetTop - 12), behavior: GM_SMOOTH });
    }
    // 平滑滚动期间的中间帧会把页码判回旧页，动画结束后再放开滚动同步
    clearTimeout(RD._jumpTimer);
    RD._jumpTimer = setTimeout(function () {
      RD.jumpTarget = 0;
      RD.cur = n;
      markActivePage();
      updatePageInd();
    }, 600);
  }

  /* ------------------------------------------------------------ 模式与字号 */

  /* 上次用的分栏译文视图（译页 / 版式对照）：只在用户从原页 / 纯原文点
     「译本页 / 译全文」时用来恢复偏好；打开文档本身不再读它。 */
  function lastSplitMode() {
    try {
      var m = localStorage.getItem('rd_mode');
      if (m === 'page' || m === 'trans') return 'page';
      if (m === 'page-dual' || m === 'dual') return 'page-dual';
    } catch (e) { /* 忽略 */ }
    return 'page-dual';
  }

  /* 点「译本页 / 译全文」时要能看到译文：已在译文视图就保持，否则回到上次的分栏视图 */
  function modeForTranslate() {
    var m = RD.mode;
    if (m === 'page' || m === 'page-dual') return m;
    return lastSplitMode();
  }

  function setMode(mode) {
    if (['pdf', 'orig', 'page', 'page-dual'].indexOf(mode) < 0) mode = 'pdf';
    // Word / PPT 没有原页图像，版式模式退回纯原文阅读流
    if (RD.fileType !== 'pdf' && (mode === 'page' || mode === 'page-dual')) mode = 'orig';
    RD.mode = mode;
    RD.transOn = mode === 'page' || mode === 'page-dual';
    var root = instRoot;
    if (!root) return;
    root.classList.remove('rd-mode-pdf', 'rd-mode-orig', 'rd-mode-page', 'rd-mode-page-dual');
    root.classList.add('rd-mode-' + mode);
    Array.prototype.forEach.call(rdQA('[data-mode]', root), function (b) {
      b.classList.toggle('on', b.dataset.mode === mode);
    });
    syncZoomToLayout();                 // 新布局下适配模式按新栏宽重算 zoom
    var tHost = $('.rd-tpages');
    setTimeout(resizePages, 80);        // 等布局生效后按新宽度重画原页
    if (mode === 'pdf') {
      if (tHost) tHost.classList.add('hidden');
      return;                           // 原页：只渲染 PDF，不发翻译请求
    }
    if (mode === 'page' || mode === 'page-dual') {
      if (tHost) tHost.classList.remove('hidden');
      ensureTransPages();
      requestAnimationFrame(function () {
        var right = $('.rd-right');
        var tp = RD.tpages[RD.cur];
        if (right && tp) right.scrollTop = Math.max(0, tp.el.offsetTop - 8);
      });
      if (RD.doc) rdEnsurePages([RD.cur]);
      try { localStorage.setItem('rd_mode', mode); } catch (e) { /* 忽略 */ }
      return;
    }
    // 纯原文阅读流（Word / PPT 与「纯原文视图」）：不翻译，只建文本流
    if (tHost) tHost.classList.add('hidden');
    ensureFlow();
  }

  /* ------------------------------------------------------------ 停靠 / 全屏 */

  /* 沉浸模式 = 阅读器铺满 + 隐藏自绘标题栏 + 系统全屏（隐藏任务栏）。
     UI 与系统状态分开：OS 全屏被用户用快捷键退出时，只同步 UI，不再反向调用。 */
  function immersiveOn() {
    return !!instRoot && instRoot.classList.contains('rd-fullscreen');
  }

  function applyImmersive(on) {
    var root = instRoot;
    if (!root) return;
    root.classList.toggle('rd-fullscreen', !!on);
    // 全屏挂 body 才能覆盖整个窗口；退出时挂回 IDE 编辑区。
    mountReaderHost(root, !!on);
    try { root.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
    // 全屏空间足够：把因窄布局自动收起的目录展开。
    if (on && root._rdNavAutoCollapsed) toggleReaderNav(false, 'auto');
    document.documentElement.classList.toggle('rd-immersive', !!on);
    try { localStorage.setItem('rd_fullscreen', on ? '1' : '0'); } catch (e) { /* 忽略 */ }
    syncFullBtn(root);
    redockReaderAsk();                // AskKit 开着时换到新的陪伴面
    setTimeout(resizePages, 80);      // 宽度变了，原页要按新宽度重画
  }

  /* 默认停靠在 #main 里（左侧应用侧栏、笔记照常可用）；点 ⤢ 才进入沉浸模式 */
  function toggleFullscreen(force) {
    var on = typeof force === 'boolean' ? force : !immersiveOn();
    applyImmersive(on);
    try {
      if (window.gmWin && typeof window.gmWin.setFullScreen === 'function') {
        window.gmWin.setFullScreen(on);          // Electron 壳：真正系统全屏
      } else if (on) {
        if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
          var p = document.documentElement.requestFullscreen();
          if (p && p.catch) p.catch(function () { /* 用户拒绝 / 不支持 */ });
        }
      } else if (document.exitFullscreen && document.fullscreenElement) {
        var q = document.exitFullscreen();
        if (q && q.catch) q.catch(function () { /* 忽略 */ });
      }
    } catch (e) { /* 全屏不可用：至少阅读器本身铺满 */ }
  }

  function syncFullBtn(root) {
    var host = root || instRoot;
    if (!host) return;
    var on = host.classList.contains('rd-fullscreen');
    // 顶栏图标与「更多」菜单各有一个入口，状态必须一起同步。
    Array.prototype.forEach.call(host.querySelectorAll('[data-act="full"]'), function (btn) {
      btn.classList.toggle('on', on);
      btn.title = on ? '退出全屏（恢复窗口）' : '全屏阅读';
      var label = btn.querySelector('span');
      var em = btn.querySelector('em');
      if (label) label.textContent = on ? '退出全屏' : '全屏阅读';
      if (em) em.textContent = on ? '⤡' : '⤢';
      else if (!label) btn.textContent = on ? '⤡' : '⤢';
    });
  }

  /* ------------------------------------------------------------ 导出译文 */
  /* 导出实现见 reader/export.js（走服务端 app/reader_export.py） */

  /* ------------------------------------------------------------ 翻译 */

  /* 译文里的公式：
     - ⟦F1⟧ = 服务端保护下来的原文符号（同原来一样原样还原）；
     - $...$ / $$...$$ = 模型自己写的 LaTeX。
     看起来像公式才交给 KaTeX（纯数字、含中文、长英文句子的不当公式）；
     KaTeX 还没加载时退回 math-pending，由 init.js 的 upgradeMath() 补渲染。 */
  function mathInlineHtml(tex, display) {
    var raw = String(tex || '');
    var t = raw.trim();
    if (!t) return '';
    if (/^[\d.,]+$/.test(t)) return null;                 // $5 / $12.30 不是公式
    if (/^\s/.test(raw) || /\s$/.test(raw)) return null;  // $5 and $ 这种货币写法
    if (/[\u3400-\u9fff]/.test(t)) return null;           // 含中文：不是公式
    if ((t.match(/[A-Za-z]{2,}/g) || []).length > 3) return null;  // 长英文句子
    if (window.katex) {
      // 模型偶尔写出坏 LaTeX：先试渲染（throwOnError），失败返回 false，
      // 调用方改成显示原始 TeX，避免阅读流里出现一块红色报错。
      try {
        return window.katex.renderToString(t, {
          displayMode: !!display, throwOnError: true, strict: false,
        });
      } catch (e) {
        return false;
      }
    }
    if (typeof mathHtml === 'function') return mathHtml(t, !!display);
    return '<span class="rd-math">' + escapeHtml(t) + '</span>';
  }

  var LATEX_FALLBACK = {
    ldots: '…', dots: '…', cdots: '⋯',
    lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
    leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈',
    in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩',
    setminus: '\\', times: '×', cdot: '·', pm: '±', infty: '∞',
    rightarrow: '→', to: '→', Rightarrow: '⇒', sum: '∑', prod: '∏', int: '∫',
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', theta: 'θ',
    lambda: 'λ', mu: 'μ', pi: 'π', sigma: 'σ', phi: 'φ', omega: 'ω'
  };
  var MATHBB_FALLBACK = { Z: 'ℤ', N: 'ℕ', R: 'ℝ', Q: 'ℚ', C: 'ℂ', P: 'ℙ' };

  /* KaTeX 排不了（坏 LaTeX / \text{中文}）时的降级：把常见命令转成 Unicode 纯文本，
     至少不把 $$...$$、\lfloor 这种源码直接摊在译文里。 */
  function latexFallback(tex) {
    var t = String(tex || '');
    t = t.replace(/\\tag\{[^{}]*\}/g, '');
    t = t.replace(/\\mathbb\{([A-Za-z])\}/g, function (m, k) {
      return MATHBB_FALLBACK[k] || k;
    });
    t = t.replace(/\\(?:mathrm|mathbf|mathit|text|operatorname)\s*\{([^{}]*)\}/g, '$1');
    t = t.replace(/\\sqrt\[([^\]]*)\]\{([^{}]*)\}/g, '√$2');
    t = t.replace(/\\sqrt\s*\{([^{}]*)\}/g, '√$1');
    t = t.replace(/\\left|\\right|\\[,;! ]/g, '');
    t = t.replace(/\\([A-Za-z]+)/g, function (m, name) {
      return LATEX_FALLBACK[name] || name;
    });
    t = t.replace(/\\([{}%$&#_])/g, '$1');
    t = t.replace(/[{}]/g, '');
    return t.replace(/\s{2,}/g, ' ').trim();
  }

  function formatInline(text, math) {
    var raw = String(text || '');
    var out = '', last = 0, m;
    var re = /⟦(F\d+)⟧|\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;
    while ((m = re.exec(raw))) {
      out += escapeHtml(raw.slice(last, m.index));
      if (m[1]) {
        // 占位符：内容必须还原，KaTeX 排不了就退回原文符号
        var v = (math && math[m[1]]) || '';
        var h = mathInlineHtml(v, false);
        out += (h == null || h === false ? escapeHtml(v) : h);
      } else {
        var tex = m[2] != null ? m[2] : m[3];
        var html = mathInlineHtml(tex, m[2] != null);
        if (html === false) {
          out += escapeHtml(tex);
        } else if (html == null) {
          // $5 / 长英文句子保持原样；真是数学（含命令或运算符）才降级排版
          var fb = latexFallback(tex);
          if (/\\[A-Za-z]+|[=^_{}<>]/.test(tex) && fb) {
            out += '<span class="rd-math-plain">' + escapeHtml(fb) + '</span>';
          } else {
            out += escapeHtml(m[0]);
          }
        } else {
          out += html;
        }
      }
      last = re.lastIndex;
    }
    out += escapeHtml(raw.slice(last));
    return out;
  }

  function blockOf(id) {
    if (RD.blockById && RD.blockById[id]) return RD.blockById[id];
    // 阅读流还没构建时也要能拿到块（联动高亮、查找、导出都依赖 rect）
    var list = (RD.doc && RD.doc.blocks) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) {
        RD.blockById = RD.blockById || {};
        RD.blockById[id] = list[i];
        return list[i];
      }
    }
    return null;
  }

  function applyTranslations(map) {
    Object.keys(map || {}).forEach(function (id) { applyTrans(id, map[id]); });
    updateProgress();
    scheduleSyncStats();
  }

  function applyTrans(id, text) {
    if (text) RD.translations[id] = text;
    else delete RD.translations[id];
    var b = blockOf(id);
    if (b && b.page) scheduleTransOverlay(b.page);
    scheduleSyncStats();
    var el = RD.blockEls[id];
    if (!el) return;
    var dst = el.querySelector('.rd-dst');
    if (!dst) return;
    if (!text) {
      el.dataset.state = 'fail';
      dst.textContent = '（这段没译出来，点「翻译本页」重试）';
      return;
    }
    dst.innerHTML = formatInline(text, b ? b.math : null);
    dst.dataset.state = 'ok';
    el.dataset.state = 'ok';
    el.classList.remove('rd-raw');
    // 译文是整段重写的：这一段的高亮 / 批注标记要跟着重新铺一遍
    if ((RD.annos || []).length) applyReaderAnnos(id);
    if (!dst.dataset.counted) {
      dst.dataset.counted = '1';
      RD.doneBlocks++;
      updateProgress();
    }
  }

  function markWarn(id, list) {
    var el = RD.blockEls[id];
    if (!el) return;
    el.classList.add('rd-warn');
    el.title = '可能有数字 / 引用丢失：' + (list || []).join('、');
  }

  function updateStat() {
    var el = $('.rd-stat');
    if (!el) return;
    if (!RD.totalBlocks) { el.textContent = ''; return; }
    var pct = Math.round(RD.doneBlocks / RD.totalBlocks * 100);
    var text = '已译 ' + RD.doneBlocks + '/' + RD.totalBlocks + ' 段 · ' + pct + '%';
    if (RD.skipped) text += ' · 跳过 ' + RD.skipped + ' 段（引用 / 表格 / 公式 / 页眉）';
    el.textContent = text;
  }

  function rdEnsurePages(pages, force) {
    if (!RD.transOn) return;                 // 原页模式：滚动/翻页都不触发翻译
    if (RD.allRequested && !force) return;   // 已要求翻译全文，滚动不必再按页排队
    (pages || []).forEach(function (p) { RD.pending.add(Number(p)); });
    if (RD.streaming || !RD.doc) return;
    var want = Array.from(RD.pending);
    RD.pending.clear();
    want = want.filter(function (p) { return force || !RD.requested.has(p); });
    if (!want.length) return;
    want.forEach(function (p) { RD.requested.add(p); });
    translate(want);
  }

  /* 术语表：见 reader/glossary.js（通过 RDR 别名调用） */

  async function translate(pages, force, retry) {
    var taskApi = (window.GMIDE && GMIDE.tasks) ? GMIDE.tasks : null;
    var retryFn = function () { translate(pages, force, retry); };
    if (taskApi) {
      taskApi.start({
        id: 'reader-translate', kind: 'translate', label: '翻译文档',
        detail: RD.rel ? String(RD.rel).split('/').pop() : '',
        focus: function () {
          try { if (instRoot) instRoot.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ }
        },
        cancel: function () {
          if (RD.stream) { try { RD.stream.abort(); } catch (e) { /* 忽略 */ } }
          if (taskApi) taskApi.finish('reader-translate', { state: 'error', error: '已取消', detail: '已取消', retry: retryFn });
        },
        retry: retryFn,
      });
    }
    try {
      var payload = { session_id: sessionId(), path: RD.rel, lang: 'zh' };
      if (pages) payload.pages = pages;
      if (force) payload.force = true;
      if (retry) payload.retry = true;
      var r = await api('/api/reader/translate', payload);
      if (!r || !r.ok) throw new Error((r && r.error) || '启动翻译失败');
      if (!r.total) {                // 已经全译过：静默返回，不打扰阅读
        if (taskApi) taskApi.remove('reader-translate');
        if (retry) toast('没有需要补译的段落', 'ok');
        return;
      }
      RD.job = r.job_id;
      RD.streaming = true;
      refreshTransBtns();
      if (taskApi) taskApi.update('reader-translate', { detail: '0/' + (Number(r.total) || '?') + ' 段' });
      streamEvents(r.job_id);
    } catch (e) {
      if (taskApi) taskApi.finish('reader-translate', { state: 'error', error: (e.message || String(e)), detail: '失败', retry: retryFn });
      toast('翻译失败：' + (e.message || e), 'error');
    }
  }

  async function streamEvents(jobId) {
    var ctrl = new AbortController();
    RD.stream = ctrl;
    var taskApi = (window.GMIDE && GMIDE.tasks) ? GMIDE.tasks : null;
    var doneSeen = false;
    try {
      var res = await fetch('/api/reader/events', {
        method: 'POST', headers: rdAuthHeaders(),
        body: JSON.stringify({ job_id: jobId, since: 0 }),
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) throw new Error('事件流断开');
      await readSSE(res, function (obj) {
        if (obj.type === 'block') {
          applyTrans(obj.id, obj.text);
          if (obj.warn) markWarn(obj.id, obj.warn);
          if (obj.term_miss) markWarn(obj.id, obj.term_miss);
          if (taskApi) {
            var totalN = Number(RD.totalBlocks || obj.total || 0);
            var doneN = Number(RD.doneBlocks || obj.done || 0);
            taskApi.update('reader-translate', { detail: doneN + '/' + (totalN || '?') + ' 段' });
          }
        } else if (obj.type === 'error') toast('部分段落翻译失败：' + (obj.message || ''), 'error');
        else if (obj.type === 'glossary') {
          if (obj.count) RD.terms = obj.count;
          RD.glossaryVersion = obj.version || RD.glossaryVersion;
        } else if (obj.type === 'stale') {
          if (obj.count) toast('术语表已更新，正在重译 ' + obj.count + ' 个受影响段落', 'ok');
        }
        else if (obj.type === 'queued') {
          RD.skipped = Number(obj.skipped || 0);
          updateStat();
          if (taskApi && obj.total) taskApi.update('reader-translate', { detail: RD.doneBlocks + '/' + obj.total + ' 段' });
        } else if (obj.type === 'done') {
          doneSeen = true;
          RD.job = null;
          RD.skipped = Number(obj.skipped || RD.skipped || 0);
          if (obj.failed) {
            toast('有 ' + obj.failed + ' 段没译出来，可在阅读器工具条上点「重试失败段」重试', 'error');
            if (taskApi) {
              taskApi.finish('reader-translate', {
                state: 'error', error: '有 ' + obj.failed + ' 段没译出来', detail: '部分失败',
                retry: function () { translate(null, false, true); },
              });
            }
          } else if (taskApi) {
            taskApi.finish('reader-translate', {
              state: 'ok', detail: (RD.doneBlocks || 0) + '/' + (RD.totalBlocks || RD.doneBlocks || 0) + ' 段',
            });
          }
          updateProgress();
        }
      });
    } catch (e) {
      if (e.name !== 'AbortError') toast('翻译事件流中断：' + (e.message || e), 'error');
      if (taskApi) {
        taskApi.finish('reader-translate', {
          state: 'error',
          error: e.name === 'AbortError' ? '已取消' : (e.message || String(e)),
          detail: e.name === 'AbortError' ? '已取消' : '中断',
          retry: function () { translate(null, false, true); },
        });
      }
    } finally {
      RD.stream = null;
      RD.streaming = false;
      if (taskApi && !doneSeen) {
        var curTask = taskApi.get ? taskApi.get('reader-translate') : null;
        if (curTask && curTask.state === 'running') {
          taskApi.finish('reader-translate', {
            state: 'error', error: '翻译事件流中断', detail: '中断',
            retry: function () { translate(null, false, true); },
          });
        }
      }
      refreshTransBtns();
      updateProgress();
      if (RD.pending.size) rdEnsurePages([]);
    }
  }

  /* ------------------------------------------------------------ 阅读位置 */

  function posKey() { return 'rd_pos_' + (RD.doc ? RD.doc.key : RD.rel); }

  function savePosSoon() {
    clearTimeout(RD._posTimer);
    RD._posTimer = setTimeout(savePos, 400);
  }

  function savePos() {
    if (!RD.doc) return;
    try {
      var flow = $('.rd-right');
      localStorage.setItem(posKey(), JSON.stringify({ page: RD.cur, top: flow.scrollTop }));
    } catch (e) { /* 忽略 */ }
  }

  function restorePos() {
    try {
      var raw = localStorage.getItem(posKey());
      if (!raw) return;
      var p = JSON.parse(raw);
      if (!p) return;
      var total = (RD.doc && RD.doc.parsed_pages) || 1;
      var savedPage = Math.max(1, Math.min(total, Number(p.page) || 1));
      setTimeout(function () {
        // 原页模式：右栏是隐藏的，阅读位置就是左栏停在哪一页
        if (RD.mode === 'pdf') {
          var left = $('.rd-left');
          var stp = RD.pages[savedPage];
          RD.cur = savedPage;
          markActivePage();
          updatePageInd();
          if (left && stp) {
            left.scrollTo({ top: Math.max(0, stp.el.offsetTop - 12), behavior: 'instant' });
          }
          return;
        }
        var flow = $('.rd-right');
        if (!flow) return;
        flow.scrollTop = Number(p.top) || 0;
        // 按恢复后的滚动位置重新算当前页，否则页码徽标会停在 1
        var top = flow.scrollTop + 80;
        var page = 1;
        var marks = flow.querySelectorAll('.rd-mark');
        for (var i = 0; i < marks.length; i++) {
          if (marks[i].offsetTop <= top) page = Number(marks[i].dataset.page);
          else break;
        }
        RD.cur = page;
        markActivePage();
        updatePageInd();
        var st = RD.pages[page];
        if (st) $('.rd-left').scrollTop = Math.max(0, st.el.offsetTop - 12);
      }, 120);
    } catch (e) { /* 忽略 */ }
  }

    return {
      gid: gid,
      open: open,
      close: close,
      applyPrefs: applyPrefs,
      isOpen: function () { return !!instRoot && !instRoot.classList.contains('hidden'); },
      current: function () { return RD.rel || ''; },
      root: function () { return instRoot; },
      applyImmersive: applyImmersive,
    };
  };  // end RDR.createInstance

  /* ---------- 多实例门面：按 IDE 编辑组（任意 gid，含 left/right/g3/g4）各持一个 Reader 实例 ---------- */
  var instances = {};
  function normReaderGid(gid) {
    var s = String(gid || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return s || 'left';
  }
  function isValidReaderGid(gid) {
    if (!gid) return false;
    try {
      if (typeof ideGroupsInit === 'function' && ideGroupsInit()[gid]) return true;
    } catch (e) { /* 忽略 */ }
    return /^[a-zA-Z0-9_-]+$/.test(String(gid));
  }
  function activeReaderGid() {
    try {
      if (typeof state !== 'undefined' && state.uiMode === 'ide' && state.ideActiveGroup) return normReaderGid(state.ideActiveGroup);
    } catch (e) { /* 忽略 */ }
    return 'left';
  }
  function getInstance(gid) {
    var id = normReaderGid(gid);
    if (!instances[id]) instances[id] = RDR.createInstance(id);
    return instances[id];
  }
  function eachInstance(fn) {
    Object.keys(instances).forEach(function (id) { if (instances[id]) fn(instances[id], id); });
  }
  function resolveGid(opts) {
    if (opts && isValidReaderGid(opts.group)) return normReaderGid(opts.group);
    if (opts && isValidReaderGid(opts.gid)) return normReaderGid(opts.gid);
    return activeReaderGid();
  }
  function handleFullScreenChange(v) {
    var target = null;
    Object.keys(instances).forEach(function (id) {
      var inst = instances[id];
      var r = inst && inst.root();
      if (r && r.classList.contains('rd-fullscreen')) target = inst;
    });
    if (!target) target = instances[activeReaderGid()] || null;
    if (target && typeof target.applyImmersive === 'function') target.applyImmersive(!!v);
  }
  if (window.gmWin && typeof window.gmWin.onFullScreen === 'function') {
    window.gmWin.onFullScreen(handleFullScreenChange);
  } else {
    document.addEventListener('fullscreenchange', function () {
      handleFullScreenChange(!!document.fullscreenElement);
    });
  }

  RDR.instances = instances;
  RDR.getInstance = getInstance;
  RDR.activeGid = activeReaderGid;

  window.Reader = {
    open: function (rel, opts) {
      opts = opts || {};
      return getInstance(resolveGid(opts)).open(rel, opts);
    },
    /* 指定分组关闭该实例；不传参数时关闭所有已打开实例（兼容“离开 IDE / 清理”场景）。 */
    close: function (gid) {
      if (gid && isValidReaderGid(gid)) {
        var id = normReaderGid(gid);
        if (instances[id]) instances[id].close();
        return;
      }
      eachInstance(function (inst) { if (inst.isOpen()) inst.close(); });
    },
    closeAll: function () {
      eachInstance(function (inst) { if (inst.isOpen()) inst.close(); });
    },
    applyPrefs: function () { eachInstance(function (inst) { inst.applyPrefs(); }); },
    isOpen: function (gid) {
      if (gid && isValidReaderGid(gid)) {
        var id = normReaderGid(gid);
        return !!(instances[id] && instances[id].isOpen());
      }
      return Object.keys(instances).some(function (id) { return !!(instances[id] && instances[id].isOpen()); });
    },
    isOpenAny: function () {
      return Object.keys(instances).some(function (id) { return !!(instances[id] && instances[id].isOpen()); });
    },
    current: function (gid) {
      var id = (gid && isValidReaderGid(gid)) ? normReaderGid(gid) : activeReaderGid();
      return instances[id] ? instances[id].current() : '';
    },
    root: function (gid) {
      var id = (gid && isValidReaderGid(gid)) ? normReaderGid(gid) : activeReaderGid();
      return instances[id] ? instances[id].root() : null;
    },
    instance: function (gid) {
      var id = (gid && isValidReaderGid(gid)) ? normReaderGid(gid) : activeReaderGid();
      return instances[id] || getInstance(id);
    },
    instances: instances,
  };
})();

