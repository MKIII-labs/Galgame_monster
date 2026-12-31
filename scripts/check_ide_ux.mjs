/**
 * IDE UX-A 轻量验收与基线（零依赖）。
 *
 * 验收范围（IDE UX-A 静态不变量）：
 *   1) 命令面板命令注册表：分组 / MRU / 快捷键与 HK_DEFS 同源 / 不可用原因（when）
 *   2) 面板可访问性：combobox / listbox / live region / min-height ≥24px
 *   3) 反馈闭环：toast 带「下一步」动作按钮、IDE 操作失败可重试
 *   4) 焦点归还 / 禁用项提示等源码不变量（交互细节由 Electron 离屏测试覆盖）
 *
 * 输出：
 *   data/eval/ide-ux/baseline.json（可作为后续 IDE-CI 任务摩擦/可访问性基线的一部分）
 * 用法：
 *   node scripts/check_ide_ux.mjs
 *   node scripts/check_ide_ux.mjs --no-write
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NO_WRITE = process.argv.includes('--no-write');
const checks = [];
function check(name, pass, detail) {
  checks.push({ name, pass: !!pass, detail: detail == null ? '' : String(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

/* ---------- 1. 在沙箱里加载 GMIDE 内核 + 命令面板，检查真实注册表 ---------- */
const storageMap = new Map();
const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  localStorage: {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(String(k), String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
  },
  document: {},
  navigator: { platform: 'Win32', userAgent: 'Node' },
  state: {},
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
try {
  vm.runInContext(read('web/ide-kernel.js'), sandbox, { filename: 'web/ide-kernel.js' });
  vm.runInContext(read('web/ide-palette.js'), sandbox, { filename: 'web/ide-palette.js' });
} catch (e) {
  check('GMIDE 内核 + 命令面板可在沙箱加载', false, e && e.message);
  process.exit(1);
}
const GMIDE = sandbox.window.GMIDE;
const commands = GMIDE.commands.all();
const hkIds = new Set();
const hkSrc = read('web/hotkeys.js');
const hkStart = hkSrc.indexOf('const HK_DEFS =');
const hkEnd = hkSrc.indexOf('function hkDef', hkStart);
for (const m of hkSrc.slice(hkStart, hkEnd).matchAll(/\bid:\s*'([^']+)'/g)) hkIds.add(m[1]);

const mapped = commands.filter((c) => c.hk);
const guarded = commands.filter((c) => typeof c.when === 'function');
const missingHk = mapped.filter((c) => !hkIds.has(c.hk)).map((c) => `${c.title}→${c.hk}`);
const dukHk = new Map();
for (const c of mapped) dukHk.set(c.hk, (dukHk.get(c.hk) || 0) + 1);
const dupHk = Array.from(dukHk.entries()).filter(([, n]) => n > 1);
check('命令面板注册命令数 ≥ 60', commands.length >= 60, `${commands.length} 条`);
check('快捷键展示与 HK_DEFS 同源（全部 hk 都能在 HK_DEFS 找到）', missingHk.length === 0, missingHk.join(', '));
check('命令面板 hk 映射无重复键位', dupHk.length === 0, dupHk.map(([k, n]) => `${k}×${n}`).join(', '));
check('命令带 when 可用性守卫 ≥ 12', guarded.length >= 12, `${guarded.length} 条`);
check('命令面板有 MRU / 任务分组 / 焦点归还 / 禁用原因源码', /最近使用/.test(read('web/ide-palette.js'))
  && /当前上下文/.test(read('web/ide-palette.js')) && /打开与导航/.test(read('web/ide-palette.js'))
  && /搜索与替换/.test(read('web/ide-palette.js')) && /审阅与 AI/.test(read('web/ide-palette.js'))
  && /终端与运行/.test(read('web/ide-palette.js')) && /预览与导出/.test(read('web/ide-palette.js'))
  && /restoreFocus/.test(read('web/ide-palette.js'))
  && /aria-disabled/.test(read('web/ide-palette.js'))
  && (/hkLabelList/.test(read('web/ide-palette.js'))
    || (/ideHkText/.test(read('web/ide-palette.js')) && /hkLabelList/.test(read('web/ide-core.js')))));
const paletteP2 = read('web/ide-palette.js');
const phase2Html = read('web/index.html');
check('Phase 2 C：命令面板任务分组计数 / 当前上下文推荐 / 空结果下一步',
  /可用/.test(paletteP2) && /contextCommandTitles/.test(paletteP2)
  && /当前上下文/.test(paletteP2) && /清空搜索/.test(paletteP2) && /cmdGroupOf/.test(paletteP2));
check('Phase 2 C：快捷键 HUD（? 面板复用 + 状态栏入口）与首次引导卡（只出现一次/可关闭）',
  /ideHudToggle/.test(paletteP2) && /hkPanelOpen\(true\)/.test(paletteP2)
  && /ideGuideMaybeShow/.test(paletteP2) && /gm\.ide\.guideSeen\.v1/.test(paletteP2)
  && /id="ide-status-hud"/.test(phase2Html) && /id="ide-guide"/.test(phase2Html)
  && /首次使用引导/.test(phase2Html) && /ideGuideDismiss/.test(paletteP2));
check('Phase 2 C：审阅术语表（保留=接受改动，撤销=拒绝改动）与快捷键 HUD 说明同步',
  /保留 = 接受改动/.test(phase2Html) && /撤销 = 拒绝改动/.test(phase2Html));
const coreP2 = read('web/ide-core.js');
const previewP2 = read('web/ide-preview.js');
const parityP2 = read('scripts/ide_parity.mjs');
const ideApiTs = read('ts/apps/server/src/api/ide.ts');
check('Phase 2 E：LSP 预热（会话进入后台起 pyright，诊断不等冷启动）',
  /lspSession\(root\)/.test(ideApiTs) && /warmed:\s*!!root/.test(ideApiTs)
  && /api\/ide\/lsp\/status/.test(read('web/ide-tree.js')));
check('Phase 2 E：预览导出单命令 + CSS 内联缓存；问题面板键盘行 + 加载态；终端切换命令',
  /ideMdPreviewExportHtml/.test(previewP2) && /mdCssCache/.test(previewP2)
  && /预览并导出 Markdown 为 HTML/.test(read('web/ide-palette.js'))
  && /终端：切换到下一个终端/.test(read('web/ide-palette.js'))
  && /正在分析当前文件/.test(coreP2) && /row\.tabIndex = 0/.test(coreP2)
  && /setAttribute\('role', 'button'\)/.test(coreP2));
check('Phase 2 K：焦点归还矩阵（面板/标签右键/底部面板/审阅中心/预览错误卡/AI 草稿）',
  /ideMenuReturnEl = tabEl/.test(read('web/ide-tabs.js')) && /returnFocus/.test(read('web/ide-review.js'))
  && /function focusAfterHide/.test(read('web/ide-panels.js')) && /hadFocus/.test(previewP2)
  && /p5\.focus_return_matrix/.test(parityP2));
check('Phase 2 S：草稿校验和/截断标记/v2 迁移、恢复耗时与重试计数、未知磁盘状态不写盘',
  /draftChecksum/.test(read('web/ide-workspace.js')) && /DRAFT_VERSION = 2/.test(read('web/ide-workspace.js'))
  && /lastRestoreMs/.test(coreP2) && /retryCount/.test(coreP2)
  && /status = .*'unknown'/.test(coreP2) && /p5\.draft_integrity_version_migration/.test(parityP2)
  && /p5\.recovery_unknown_retry_timing/.test(parityP2));
check('Phase 2 R：打开/切标签增量同步、次要渲染延后一帧、IDE 模式暂停首页漂移动画、导出样式缓存',
  /function ideSyncTabsActive/.test(read('web/ide-tabs.js')) && /ideSyncTabsActive\(g\)/.test(coreP2)
  && /requestAnimationFrame\(\(\) => \{\s*if \(state\.ideOpen !== rel/.test(coreP2)
  && /data-ui-mode="ide".*nh-blob/.test(read('web/css/ide.css'))
  && /mdCssCache/.test(previewP2));

/* 可用性原因动作验证（使用真实 resolve） */
const resolve = GMIDE.commands.resolve;
sandbox.state = {};
const noFile = resolve('保存当前文件');
check('无打开文件时「保存当前文件」禁用并给出原因', noFile.enabled === false && /打开一个文件/.test(noFile.reason), noFile.reason);
sandbox.state = { ideOpen: 'a.js' };
check('打开文件后「保存当前文件」恢复可用', resolve('保存当前文件').enabled === true);
sandbox.state = { ideOpen: 'README.md' };
check('Markdown 文件启用 Markdown 预览', resolve('Markdown 预览').enabled === true);
const noTex = resolve('编译 LaTeX（生成 PDF）');
check('非 LaTeX 文件禁用编译并说明原因', noTex.enabled === false && /LaTeX/.test(noTex.reason), noTex.reason);
sandbox.state = { debugActive: false };
const noDbg = resolve('单步跳过');
check('未启动调试时单步禁用并说明原因', noDbg.enabled === false && /调试/.test(noDbg.reason), noDbg.reason);
check('GMIDE.commands.run 会拒绝禁用命令', GMIDE.commands.run('单步跳过') === false);

/* ---------- 2. HTML / CSS / 反馈闭环不变量 ---------- */
const html = read('web/index.html');
const loader = read('web/feature-loader.js');
check('命令面板具备 combobox / listbox / aria-label / live count',
  /id="ide-cmd-input"[^>]*role="combobox"/.test(html)
  && /aria-controls="ide-cmd-list"/.test(html)
  && /aria-label="命令与文件快速选择"/.test(html)
  && /id="ide-cmd-count"[^>]*aria-live="polite"/.test(html)
  && /id="ide-cmd-list"[^>]*role="listbox"/.test(html));
check('命令面板有键盘提示 footer', /id="ide-cmd-hint"[^>]*>↑↓ 选择/.test(html));
const css = read('web/css/ide.css');
check('命令面板行高满足 ≥24px 命中区', /\.ide-cmd-item\s*\{[^}]*min-height:\s*24px/.test(css));
check('命令面板分组 / 禁用态 / 计数样式存在',
  /\.ide-cmd-group\s*\{/.test(css) && /\.ide-cmd-item\.disabled\s*\{/.test(css) && /\.ide-cmd-count\s*\{/.test(css));
check('Phase 0 布局基线：命令面板视口 fixed 居中 + #ide-panel 统一 data-surface 状态',
  /\.ide-cmd\s*\{[^}]*position:\s*fixed/.test(css)
  && /\.ide-cmd\s*\{[^}]*top:\s*clamp\(/.test(css)
  && /\.ide-cmd\s*\{[^}]*z-index:\s*var\(--z-palette\)/.test(css)
  && /data-surface="file"/.test(html)
  && /function ideSyncSurface\(/.test(read('web/ide-tabs.js'))
  && /dataset\.surface/.test(read('web/ide-tabs.js'))
  && /ideSyncSurface\(\)/.test(read('web/ide-core.js')) && /ideSyncSurface\(\)/.test(read('web/ide-preview.js'))
  && /ideSyncSurface/.test(read('web/reader.js')));
check('Phase 1/2/3 布局：预览/MD/审阅/PDF 并入 tabsbar 上下文，浏览器工具条独立一行，旧顶栏 DOM/CSS 已移除',
  !/ide-md-head/.test(html) && !/ide-preview-tabsbar/.test(html) && !/ide-preview-bar/.test(html)
  && !/\.ide-md-head\b/.test(css) && !/\.ide-preview-tabsbar\b/.test(css) && !/\.ide-preview-bar\b/.test(css)
  && /id="ide-md-ctx"/.test(html) && !/id="ide-md-split"/.test(html) && !/id="ide-md-edit"/.test(html) && !/id="ide-md-view"/.test(html)
  && /id="ide-md-btn"/.test(html) && /id="i-open-preview"/.test(html) && /id="i-file-code"/.test(html)
  && /id="ide-browser-bar"/.test(html) && /id="ide-browser-ctx"/.test(html) && /\.ide-browser-ctx\b/.test(css)
  && /data-pop="ide-preview-pages-menu"/.test(html) && /id="ide-preview-pages-menu"/.test(html)
  && /id="ide-review-more-btn"/.test(html) && /id="ide-review-extra"/.test(html)
  && /ideCrumbsShown/.test(read('web/ide-tabs.js')) && /gm\.ide\.crumbs/.test(read('web/ide-tabs.js'))
  && /显示 \/ 隐藏面包屑/.test(read('web/ide-palette.js'))
  && /\.review-bar\.in-tabsbar/.test(css) && !/md-split/.test(css)
  && /\.ide-tabsbar > \.rd-bar\.in-tabsbar/.test(css)
  && /classList\.add\('in-tabsbar'\)/.test(read('web/ide-tabs.js')) && /ideSyncSurface\(\)/.test(read('web/ide-preview.js'))
  && /classList\.toggle\('hidden', s !== 'browser'\)/.test(read('web/ide-tabs.js'))
  && /ideMdOpenToSide/.test(read('web/ide-preview.js')) && /in-tabsbar/.test(read('web/ide-tabs.js')));
check('Phase 3 布局收尾：容器查询按编辑组宽度收拢 header，菜单/列表语义与 24px 命中区',
  /container-type:\s*inline-size/.test(css) && /@container ide-pane \(max-width: 600px\)/.test(css)
  && /@container ide-pane \(max-width: 300px\)/.test(css) && /@container ide-pane \(max-width: 150px\)/.test(css)
  && /\.ide-browser-ctx \.field-input/.test(css) && /\.rd-bar\.in-tabsbar \.rd-pageinput \{ height: 24px/.test(css)
  && /role="listbox"/.test(html) && /setAttribute\('role', 'option'\)/.test(read('web/ide-preview.js'))
  && /aria-label="预览网址"/.test(html) && /aria-label="页码"/.test(read('web/reader.js'))
  && /aria-label="关闭浏览器页签"/.test(html)
  && /closePops\(\);\s*\n?\s*if \(popTrig\)/.test(read('web/ide-preview.js')));
check('EditorItem 模型层：MD 同 tab viewMode、PDF 正式 tab、浏览器页面为 editor tab',
  !/ide-tab-mdprev/.test(read('web/ide-tabs.js')) && !/ide-tab-mdprev/.test(css)
  && /function openPdfItem\(/.test(coreP2) && /g\.activeItem = rel/.test(coreP2)
  && !/rd-ide-tab/.test(read('web/reader.js')) && !/\.rd-ide-tab\b/.test(read('web/css/reader.css'))
  && /function ideIsBrowserItem\(/.test(read('web/ide-tabs.js')) && /function ideBrowserItemsSync\(/.test(read('web/ide-tabs.js'))
  && /browserTabs: browserTabsState/.test(previewP2) && /activateBrowserItem: ideBrowserActivateItem/.test(previewP2)
  && /mdEditMode/.test(coreP2) && /ideActiveItem/.test(coreP2)
  && /ideIsBrowserItem/.test(read('web/ide-workspace.js')) && /ideCloseBrowserItem/.test(read('web/ide-tabs.js'))
  && /function mdBoxEl\(/.test(previewP2) && /function mdStateOf\(/.test(previewP2)
  && /function rcEnsureGroupDom\(/.test(read('web/ide-review.js')) && /function ideSyncReviewBars\(/.test(read('web/ide-review.js')));
check('Phase 4B2a 浏览器按分组实例：左右克隆 DOM、按组视图/归属/面板、桌面多面板',
  /function pvEnsureGroup\(/.test(previewP2) && /function browserViewOf\(/.test(previewP2)
  && /function browserOwnersState\(/.test(previewP2) && /function idePreviewOnGroupActivated\(/.test(previewP2)
  && /function browserPanelFor\(/.test(previewP2) && /panelId: id/.test(previewP2)
  && /idePreviewOnGroupActivated/.test(coreP2)
  && /panels = new Map\(\)/.test(read('desktop/builtin-browser.js'))
  && /panelId/.test(read('desktop/builtin-browser.js'))
  && /d10\.browser_dual_group/.test(parityP2));
check('Phase 4C 通用 Grid 编辑组：组头拆分按钮/菜单、预设布局、最大化/锁定、快照',
  (/ide-layout\.js/.test(html) || /ide-layout\.js/.test(loader))
  && /window\.ideLayoutSplit = ideLayoutSplit/.test(read('web/ide-layout.js'))
  && /function ideLayoutApplyPreset\(/.test(read('web/ide-layout.js'))
  && /ide-group-split/.test(read('web/ide-layout.js')) && /ide-group-actions/.test(read('web/css/ide.css'))
  && /编辑器布局：2×2 网格/.test(read('web/ide-palette.js'))
  && /ideLayoutSplit/.test(coreP2) && /ideLayoutLeafIds/.test(coreP2)
  && /d\.groups = \{\}/.test(read('web/ide-workspace.js')) && /normalizeLayout/.test(read('web/ide-workspace.js'))
  && /d13\.editor_grid_layout/.test(parityP2) && /grid_layout_generic_groups/.test(read('scripts/ide_layout_budget.mjs'))
  && !/ide-md-more-btn/.test(read('web/index.html')) && /关闭 Markdown 预览/.test(read('web/ide-layout.js'))
  && /ideLayoutCopyToNeighbor/.test(read('web/ide-layout.js'))
  && /function ideMdSchedule\(relIn\)/.test(read('web/ide-preview.js')) && /ideMdSchedule\(rel\)/.test(read('web/ide-core.js'))
  && /md_cross_group_live_preview/.test(read('scripts/ide_layout_budget.mjs')) && !/mdSplit/.test(read('web/ide-preview.js'))
  && !/ide-md-toc/.test(html) && !/ideMdToc/.test(read('web/ide-preview.js')) && !/\.ide-md-toc\b/.test(css)
  && !/\.ide-seg\b/.test(css) && /function ideMdTitleAction\(/.test(read('web/ide-preview.js'))
  && /function ideMdSyncActionBtn\(/.test(read('web/ide-preview.js')) && /ideMdTitleAction/.test(read('web/ide-layout.js')));
check('Phase 4B2b PDF 阅读器按分组实例：实例工厂 / 多实例门面 / 分组接线',
  /RDR\.createInstance = function/.test(read('web/reader.js'))
  && /function getInstance\(gid\)/.test(read('web/reader.js'))
  && /root\.id = gid === 'left' \? 'rd-root' : 'rd-root-'/.test(read('web/reader.js')) && /d10\.reader_dual_group/.test(parityP2)
  && /RDR\.makeZoom = function/.test(read('web/reader/zoom.js'))
  && /RDR\.makeFind = function/.test(read('web/reader/find.js'))
  && /RDR\.makeThumbs = function/.test(read('web/reader/thumbs.js'))
  && /RDR\.makeGlossary = function/.test(read('web/reader/glossary.js'))
  && /RDR\.makeExport = function/.test(read('web/reader/export.js'))
  && /function createState\(/.test(read('web/reader/state.js'))
  && /Reader\.open\(rel, \{ group: g\.id \}\)/.test(coreP2)
  && /rd-bar\[data-rd-gid/.test(read('web/ide-tabs.js'))
  && /pdf_per_group_instances/.test(read('scripts/ide_layout_budget.mjs')));
check('VS Code 预览页签对齐：enablePreview / QuickOpen / Keep Open / 双击固定',
  /function idePreviewEnabled\(/.test(read('web/ide-tabs.js'))
  && /function idePreviewFromQuickOpenEnabled\(/.test(read('web/ide-tabs.js'))
  && /保持打开（Keep Open）/.test(read('web/ide-tabs.js'))
  && /保持编辑器打开（关闭预览页签）/.test(read('web/ide-palette.js'))
  && /恢复预览页签（资源管理器单击进入预览）/.test(read('web/ide-palette.js'))
  && /ideOpenFromQuickOpen/.test(read('web/ide-palette.js'))
  && /const wantPreview =/.test(read('web/ide-core.js'))
  && /ideTreePreviewTimer/.test(read('web/ide-tree.js')));
const coreJs = read('web/core.js');
check('toast 支持 action 动作按钮并输出可聚焦按钮',
  /function toast\(msg, type, opts\)/.test(coreJs) && /className = 'toast-act'/.test(coreJs));
const overlayCss = read('web/css/base-overlay.css');
check('toast 动作按钮具备样式与焦点环', /\.toast-act\s*\{/.test(overlayCss) && /\.toast-act:focus-visible/.test(overlayCss));
check('IDE 决策失败提示带「重试」下一步', /label:\s*'重试'/.test(read('web/ide-core.js')));
check('侧栏活动栏按钮同步 aria-pressed / aria-label', /aria-pressed/.test(read('web/ide-panels.js')));
const reviewJs = read('web/ide-review.js');
check('审阅面板按钮在模板挂载后补绑（P2 统一审阅中心模块）',
  /function ideReviewBindUI\(\)/.test(reviewJs)
  && /rcEl\('ide-review-keep'\)/.test(reviewJs)
  && /ideReviewBindUI\(\)/.test(read('web/init.js'))
  && /function rcOpenSurface\(surface\)[\s\S]{0,600}ensurePanelMounted\('ide-panel'\)/.test(reviewJs)
  && /surface === 'modal' \? 'left'/.test(reviewJs));

/* ---------- 2.4 P2 统一审阅中心 / DiffViewer ---------- */
check('统一审阅中心单容器接入 IDE 与 Solo 弹窗，旧 Git diff 视图已移除',
  /id="review-center"/.test(html) && /id="review-modal-card"/.test(html)
  && !/id="ide-git-diff"/.test(html) && !/id="ide-git-review"/.test(html)
  && !/ide-git-diff/.test(read('web/ide-core.js')));
check('四个审阅入口共用 ReviewCenter（AI 审阅 / Git diff / Git AI 审查 / 逐段）',
  ['ideReviewAdd', 'ideReviewShow', 'ideGitOpenDiff', 'ideGitReview', 'ideGitOpenPatch', 'rcStepHunk', 'rcRenderHunkBar']
    .every((x) => reviewJs.includes(x))
  && /GMIDE\.diff\.apply/.test(reviewJs) && !/function ideEnsureReviewEditor/.test(read('web/ide-core.js')));
check('审阅全部接受 / 全部拒绝确认 / 过期路径 / 摘要折叠 / 批注锚点已实现',
  ['ide-review-accept-all', 'ide-review-reject-all', 'ide-review-annos-btn', 'summary-fold', 'rc-keep-expired', 'rc-retry']
    .every((x) => reviewJs.includes(x) || html.includes(x))
  && reviewJs.includes("ideChoose('全部拒绝改动'"));
check('审阅快捷键接入 HK_DEFS / 快捷键说明 / 命令面板',
  ['ide.reviewAccept', 'ide.reviewReject', 'ide.reviewAcceptAll', 'ide.reviewRejectAll', 'ide.reviewPrev', 'ide.reviewNext', 'ide.reviewSummary']
    .every((id) => read('web/hotkeys.js').includes(id) && read('web/hk-doc.js').includes(id))
  && /审阅：全部拒绝（确认）/.test(read('web/ide-palette.js')) && /审阅：接受当前改动/.test(read('web/ide-palette.js')));

/* ---------- 2.5 P1 统一预览 / 导出宿主 ---------- */
const previewJs = read('web/ide-preview.js');
const paletteJs = read('web/ide-palette.js');
const hotkeysJs = read('web/hotkeys.js');
const modeShellJs = read('web/mode-shell.js');
check('统一预览宿主脚本已接入（首屏或 ide 组按需加载，进入 IDE 前完成）',
  (/ide-preview\.js/.test(html)
    && html.indexOf('/static/ide-preview.js') > 0
    && html.indexOf('/static/ide-preview.js') < html.indexOf('/static/ide-core.js'))
  || (/static\/ide-preview\.js/.test(loader)
    && /function ensureIdeGroup/.test(modeShellJs)
    && /gmLoadGroup\('ide'\)/.test(modeShellJs)));
check('预览状态卡 / 未保存标记 / 导出任务条节点齐全',
  /id="ide-preview-state"/.test(html) && /id="ide-md-state"/.test(html)
  && /id="ide-md-dirty"/.test(html) && /id="ide-pv-task"/.test(html));
check('预览错误三动作与导出任务动作已实现（重试 / 默认应用 / 日志 / 打开 / 定位）',
  ['browser-retry', 'browser-open-default', 'browser-view-logs', 'md-retry', 'md-open-default',
    'export-retry', 'export-open', 'export-reveal'].every((x) => previewJs.includes(x))
  && /localPathFromUrlOrAbs/.test(previewJs) && /sandboxRelForLocal/.test(previewJs)
  && /文件不在当前工作区/.test(previewJs) && /系统浏览器/.test(previewJs));
check('预览状态卡 / 任务条样式与减弱动效规则存在',
  /\.pv-state\s*\{/.test(css) && /\.pv-task\s*\{/.test(css) && /\.pv-progress\s*\{/.test(css)
  && /prefers-reduced-motion/.test(css) && /\.ide-md-dirty\s*\{/.test(css));
check('预览 / 导出命令与禁用原因、HTML 预览快捷键已注册',
  /导出当前 Markdown 为 HTML/.test(paletteJs)
  && /关闭当前预览/.test(paletteJs) && /重新加载当前预览/.test(paletteJs)
  && /ed\.htmlPreview/.test(paletteJs) && /id:\s*'ed\.htmlPreview'/.test(hotkeysJs)
  && /ed\.htmlPreview/.test(read('web/hk-doc.js')));

/* ---------- 2.6 P3 工作台组件化：TreeView / SearchView / TabStrip / PanelHost / 快照 / 命令中心 ---------- */
const workspaceJs = read('web/ide-workspace.js');
const treeJs = read('web/ide-tree.js');
const searchJs = read('web/ide-search.js');
const tabsJs = read('web/ide-tabs.js');
const panelsJs = read('web/ide-panels.js');
const kernelJs = read('web/ide-kernel.js');
const initJs = read('web/init.js');
check('P3 新模块已接入（首屏或 ide 组按需加载，进入 IDE 前完成）',
  ((/ide-workspace\.js/.test(html) && /ide-tree\.js/.test(html) && /ide-search\.js/.test(html)
    && /ide-tabs\.js/.test(html)
    && html.indexOf('/static/ide-workspace.js') < html.indexOf('/static/ide-core.js')
    && html.indexOf('/static/ide-tree.js') > html.indexOf('/static/ide-core.js'))
  || (/static\/ide-workspace\.js/.test(loader) && /static\/ide-tree\.js/.test(loader)
    && /static\/ide-search\.js/.test(loader) && /static\/ide-tabs\.js/.test(loader)
    && /function ensureIdeGroup/.test(modeShellJs)
    && /gmLoadGroup\('ide'\)/.test(modeShellJs)))
  && /GMIDE\.tree =/.test(treeJs) && /GMIDE\.search =/.test(searchJs) && /GMIDE\.tabs =/.test(tabsJs)
  && /K\.workspace =/.test(workspaceJs));
check('TreeView：键盘菜单键 / 失败重试 / 空态新建 / ARIA treeitem 与旧实现已从 core 删除',
  /function ideTreeBindUI/.test(treeJs) && /ContextMenu/.test(treeJs) && /data-tree-retry/.test(treeJs)
  && /data-tree-newfile/.test(treeJs) && /role', 'treeitem'/.test(treeJs)
  && /ideTreeBindUI\(\)/.test(read('web/ide-core.js'))
  && !/function buildIdeNodes\(/.test(read('web/ide-core.js'))
  && !/function loadIdeTree\(/.test(read('web/ide-core.js')));
check('SearchView：范围 / include-exclude / 进度取消 / dry-run 未保存冲突 / 单次撤销与旧实现迁移',
  /ide-search-scope-file/.test(html) && /ide-search-include/.test(html) && /ide-search-exclude/.test(html)
  && /ide-search-cancel/.test(html) && /ide-search-progress/.test(html) && /ide-replace-undo/.test(html)
  && /\/api\/ide\/search\/stream/.test(searchJs) && /ideUndoLastReplace/.test(searchJs)
  && /未保存修改/.test(searchJs) && /ideReplaceAll/.test(searchJs)
  && !/function ideSearch\(/.test(read('web/ide-core.js'))
  && !/function ideReplaceAll\(/.test(read('web/ide-core.js')));
check('搜索后端：include/exclude/大小写/正则/单文件 + SSE 进度取消',
  /export async function searchInSandbox/.test(read('ts/apps/server/src/domain/ideSearch.ts'))
  && /\/api\/ide\/search\/stream/.test(read('ts/apps/server/src/api/ide.ts'))
  && /splitGlobs/.test(read('ts/apps/server/src/domain/ideEdit.ts'))
  && /excludeRxs/.test(read('ts/apps/server/src/domain/ideEdit.ts')));
check('TabStrip / Split：ARIA / 预览固定 / 跨分组拖拽 / 比例记忆 / 窄屏合并 / 恢复',
  /role', 'tab'/.test(tabsJs) && /ideMoveTabToGroup/.test(tabsJs) && /ideRestoreWorkspaceTabs/.test(tabsJs)
  && /IDE_SPLIT_MIN_W/.test(tabsJs) && /ideLayoutApplyRatio/.test(tabsJs)
  && /moveToGroup: ideMoveTabToGroup/.test(tabsJs)
  && !/function renderIdeTabsGroup\(/.test(read('web/ide-core.js'))
  && !/function ideSplitToggle\(/.test(read('web/ide-core.js')));
check('PanelHost：统一注册表（侧栏 + 终端/问题/大纲/结果/调试）/ 双击最大化 / 键盘页签 / 快照恢复',
  /PANEL_REGISTRY/.test(panelsJs) && /BOTTOMS/.test(panelsJs) && /debug:/.test(panelsJs)
  && /function restore\(\)/.test(panelsJs) && /ideBottomBind\._restored/.test(panelsJs)
  && /keydown/.test(panelsJs) && /ide-term-use-workspace|GMIDE\.workspace/.test(read('web/ide-term.js')));
check('工作区快照 v1：版本化存储 / 旧键无损迁移 / 损坏回退 / 侧栏宽度与底部高度统一',
  /VERSION = 1/.test(workspaceJs) && /gm\.ide\.workspace/.test(workspaceJs)
  && /ide_recent_v1/.test(workspaceJs) && /ide_ws_collapsed_v1/.test(workspaceJs)
  && /ide_term_height_v1/.test(workspaceJs) && /gm\.ide\.panelTab/.test(workspaceJs)
  && /gm\.ide\.workspace\.bak/.test(workspaceJs) && /function applyConfigDefaults/.test(workspaceJs)
  && /GMIDE\.workspace/.test(read('web/init.js')));
check('命令中心：快捷键/工具栏/菜单同源注册表、MRU 与禁用原因',
  /runByHk/.test(kernelJs) && /runAndNotify/.test(kernelJs) && /noteMru/.test(kernelJs)
  && /runByHk/.test(initJs) && /runAndNotify/.test(initJs)
  && /cmd: '重命名当前文件'/.test(treeJs) && /commands\.noteMru/.test(read('web/ide-palette.js'))
  && /关闭当前标签/.test(read('web/ide-palette.js')) && /撤销上次替换/.test(read('web/ide-palette.js')));

/* ---------- 2.7 P4 编辑器与 AI 协作：乐观打开 / AI 草稿与取消 / 统一后台任务 / 命令中心键位 ---------- */
const tasksJs = read('web/ide-tasks.js');
const readerJs = read('web/reader.js');
const coreJsP4 = read('web/ide-core.js');
check('统一后台任务模块已接入并在 core 之前加载；状态栏任务条节点与样式齐全',
  ((/ide-tasks\.js/.test(html) && html.indexOf('/static/ide-tasks.js') < html.indexOf('/static/ide-core.js'))
    || (/static\/ide-tasks\.js/.test(loader) && loader.indexOf('/static/ide-tasks.js') > 0
      && loader.indexOf('/static/ide-tasks.js') < loader.indexOf('/static/ide-core.js')))
  && /id="ide-status-tasks"/.test(html)
  && /GMIDE\.tasks =|K\.tasks =/.test(tasksJs)
  && /function start\(|function finish\(|function run\(/.test(tasksJs)
  && /ide-task-chip/.test(css) && /ide-task-cancel/.test(tasksJs)
  && /prefers-reduced-motion/.test(css));
check('构建 / 调试 / 导出 / 翻译任务接入统一任务中心（可取消 / 失败原因 / 重试）',
  /GMIDE\.tasks/.test(read('web/ide-preview.js'))
  && /GMIDE\.tasks/.test(readerJs) && /翻译文档/.test(readerJs)
  && /label: '编译 LaTeX'/.test(coreJsP4) && /label: '构建 C\/C\+\+'/.test(coreJsP4)
  && /label: 'ruff 检查'/.test(coreJsP4) && /ideDebugTaskSync/.test(coreJsP4)
  && /cancelExport/.test(read('web/ide-preview.js')));
check('乐观打开：加载骨架 / 失败占位（重试 / 关闭）/ 慢文件不抢占，新开失败状态不会卡住标签',
  /ide-skeleton/.test(html) && /id="ide-loading-retry"/.test(html) && /id="ide-loading-close"/.test(html)
  && /function ideOpenFailure\(/.test(coreJsP4) && /ideLastOpen/.test(coreJsP4)
  && /failMsg/.test(coreJsP4) && /打开失败/.test(coreJsP4)
  && /\.ide-skeleton/.test(css) && /\.ide-loading\.error/.test(css));
check('AI 补全：无轻量模型零请求与设置入口、取消中止请求并隐藏 ghost（Esc）、改键提示',
  /function ideAiCancel\(/.test(coreJsP4) && /ideAiNotReadyHint/.test(coreJsP4)
  && /ctrl\.abort\(\)/.test(coreJsP4) && /inlineSuggest\.hide/.test(coreJsP4)
  && /if \(!ideAiReady\(\)\) \{ ideAiNotReadyHint\(\); return; \}/.test(coreJsP4)
  && /配置轻量模型（AI Tab 补全）/.test(read('web/ide-palette.js'))
  && /gmOpenSettings\(\{ tab: 'chat' \}\)/.test(coreJsP4));
check('AI 内联改写：先草稿 / diff 再应用（应用 / 重试 / 取消 / Esc 中止），应用后可撤销',
  /id="ide-ai-draft"/.test(html) && /id="ide-ai-draft-apply"/.test(html)
  && /id="ide-ai-draft-retry"/.test(html) && /id="ide-ai-draft-cancel"/.test(html)
  && /function ideAiDraftDiffHtml/.test(coreJsP4) && /function ideInlineApply/.test(coreJsP4)
  && /function ideInlineEditRun/.test(coreJsP4) && /editor\.action\.inlineSuggest|executeEdits\('gm-inline-edit'/.test(coreJsP4)
  && /gm-ai-undo/.test(coreJsP4) && /\.ide-ai-draft/.test(css));
check('命令中心键位与工具栏同源：data-hk 同步、改键后刷新、运行 / 终端 / 选区命令禁用原因',
  /function ideSyncKeyHints/.test(coreJsP4) && /function ideHkText/.test(coreJsP4)
  && /data-hk="ide\.save"/.test(html) && /data-hk="ide\.chatFold"/.test(html)
  && /ideSyncKeyHints/.test(read('web/hotkeys.js'))
  && /canRunFile/.test(read('web/ide-palette.js')) && /needTermAlive/.test(read('web/ide-palette.js'))
  && /needSelection/.test(read('web/ide-palette.js')));

/* ---------- 2.8 P5 工作区恢复 / 草稿 / 崩溃恢复 / 无障碍收尾 ---------- */
check('P5 工作区快照：未保存草稿 / 审阅队列 / cleanExit 运行时状态入版本化存储并可恢复',
  /drafts: \[\]/.test(workspaceJs) && /review: \{ items: \[\]/.test(workspaceJs)
  && /runtime: \{ cleanExit: true/.test(workspaceJs)
  && /upsertDraft\(/.test(workspaceJs) && /removeDraft\(/.test(workspaceJs)
  && /setCleanExit\(/.test(workspaceJs)
  && /function ideReviewRestoreSnapshot/.test(read('web/ide-review.js'))
  && /restoreSnapshot: ideReviewRestoreSnapshot/.test(read('web/ide-review.js')));
check('P5 草稿备份与恢复：输入/保存/关闭联动、恢复条（恢复草稿 / 另存副本 / 丢弃）与崩溃恢复提示',
  /id="ide-recovery"/.test(html) && /role="region" aria-label="工作区恢复"/.test(html)
  && /function ideDraftSchedule/.test(coreJsP4) && /function ideDraftFlush/.test(coreJsP4)
  && /ideDraftSchedule\(rel\)/.test(coreJsP4) && /ideDraftClear\(rel\)/.test(coreJsP4)
  && /function ideRecoveryCheck/.test(coreJsP4) && /function ideRecoveryRestore/.test(coreJsP4)
  && /function ideRecoverySaveCopy/.test(coreJsP4) && /function ideRecoveryDiscard/.test(coreJsP4)
  && /function ideRecoveryRestoreWorkspace/.test(coreJsP4) && /function ideRecoveryUseDefaultLayout/.test(coreJsP4)
  && /ideRecoveryHoldTabs/.test(read('web/ide-tabs.js'))
  && /ideDraftClear/.test(read('web/ide-tabs.js'))
  && /ideDraftSchedule/.test(read('web/ide-core.js'))
  && /beforeunload/.test(coreJsP4) && /pagehide/.test(coreJsP4));
check('P5 无障碍与视觉：命中区 ≥24×24 修正、全局减弱动效跟随、恢复条与 ARIA',
  /\.ide-workspace\s*\{[^}]*min-height:\s*24px/.test(css)
  && /\.ide-row\s*\{[^}]*min-height:\s*24px/.test(css)
  && /\.ide-crumb\s*\{[^}]*min-height:\s*24px/.test(css)
  && /\.ide-status\s*\{[^}]*min-height:\s*24px/.test(css)
  && /\.ide-zoom-ctl button,\s*\.ide-zoom-val\s*\{[^}]*min-width:\s*24px[^}]*min-height:\s*24px/.test(css)
  && /#ide-panel \*,\s*#ide-panel \*::before,\s*#ide-panel \*::after\s*\{[^}]*animation-duration:\s*\.001ms/.test(css)
  && /\.ide-recovery\s*\{/.test(css) && /\.ide-recovery-state\.missing/.test(css)
  && /prefers-reduced-motion/.test(css));

/* ---------- 2.9 P6 Phase 1：任务事件探针 / T2 指标 / T6 R 口径诊断 ---------- */
const probeJs = read('web/ide-probe.js');
const taskMetricsJs = read('scripts/ide_task_metrics.mjs');
const metricsJs = read('scripts/ide_metrics.mjs');
const parityJs = read('scripts/ide_parity.mjs');
check('P6 T1：页面本地任务事件探针上线（无网络上报）并接入核心/命令/搜索/终端/审阅/调色板',
  ((/ide-probe\.js/.test(html) && html.indexOf('/static/ide-probe.js') < html.indexOf('/static/ide-core.js'))
    || (/static\/ide-probe\.js/.test(loader) && loader.indexOf('/static/ide-probe.js') > 0
      && loader.indexOf('/static/ide-probe.js') < loader.indexOf('/static/ide-core.js')))
  && /window\.__ideTaskMetrics\s*=\s*K\.probe/.test(probeJs)
  && /startTask|endTask/.test(probeJs) && /function summary\(/.test(probeJs)
  && !/fetch\s*\(/.test(probeJs) && !/XMLHttpRequest/.test(probeJs)
  && /file\.open\.start/.test(coreJsP4) && /file\.save\.end/.test(coreJsP4)
  && /tab\.switch/.test(coreJsP4) && /editor\.edit/.test(coreJsP4)
  && /cmd\.run/.test(read('web/ide-kernel.js'))
  && /search\.start/.test(read('web/ide-search.js')) && /search\.end/.test(read('web/ide-search.js'))
  && /term\.start/.test(read('web/ide-term.js')) && /term\.switch/.test(read('web/ide-term.js'))
  && /review\.settle\.end/.test(read('web/ide-review.js'))
  && /palette\.open/.test(read('web/ide-palette.js')));
check('P6 T2：任务实测脚本（原型 1/2/5/8）+ parity 探针采集与双列产物 + C 代理信号',
  /PROTO_IDS = \[1, 2, 5, 8\]/.test(taskMetricsJs) && /--self-test/.test(taskMetricsJs)
  && /computeTaskMetrics/.test(taskMetricsJs) && /old_task_times/.test(taskMetricsJs)
  && /startTask\(1/.test(parityJs) && /startTask\(2/.test(parityJs)
  && /startTask\(5/.test(parityJs) && /startTask\(8/.test(parityJs)
  && /p6\.task_probe_prototype/.test(parityJs) && /task-metrics\.json/.test(parityJs)
  && /c_signals/.test(taskMetricsJs) && /c_signals_note/.test(taskMetricsJs));
check('P6 T6：R/E 口径诊断字段（不改 F 公式，显式记录帧量子与墙钟离群）与 n≥30 采样',
  /r_analysis/.test(metricsJs) && /frame_quantum_ms:\s*33\.3/.test(metricsJs)
  && /formula_unchanged:\s*true/.test(metricsJs) && /e_analysis/.test(metricsJs)
  && /outlier_tasks/.test(metricsJs)
  && /n≥30/.test(parityJs) && /for \(let i = 0; i < 30; i\+\+\)/.test(parityJs));
const studyJs = read('scripts/ux_study_score.mjs');
const consJs = read('scripts/check_ide_consistency.mjs');
const faultJs = read('scripts/ide_fault_matrix.mjs');
const ciJs = read('scripts/check_ide_ci.mjs');
check('P6 T3：用户研究计分工具（SUS/NASA-TLX/任务指标，不伪造主观数据）',
  /export function susScore/.test(studyJs) && /export function tlxRaw/.test(studyJs)
  && /export function scoreStudy/.test(studyJs) && /--self-test/.test(studyJs)
  && /--template/.test(studyJs) && /target_met/.test(studyJs)
  && /ux-study\.json/.test(studyJs));
check('P6 T4：K 一致与可预期矩阵（五类场景 proxy 成功率，接入门禁）',
  /export function buildMatrix/.test(consJs) && /proxy_success_rate/.test(consJs)
  && /recovery/.test(consJs) && /focus_keyboard/.test(consJs) && /shortcuts_commands/.test(consJs)
  && /conflict_undo/.test(consJs) && /draft_safety/.test(consJs) && /--self-test/.test(consJs)
  && /check_ide_consistency\.mjs/.test(ciJs) && /parity\.k_consistency_matrix/.test(ciJs));
check('P6 T5：S 故障注入矩阵（≥10 场景 + 防丢失编辑守卫，接入门禁）',
  /export function buildFaultMatrix/.test(faultJs) && /lost_edit_guard/.test(faultJs)
  && /rows\.length >= 10/.test(faultJs) && /--self-test/.test(faultJs)
  && /ide_fault_matrix\.mjs/.test(ciJs) && /parity\.s_fault_matrix/.test(ciJs));
check('P6 T7：任务 4 AI 补全与任务 6 Git 临时仓库夹具（桩模型，不碰用户资料库/真实仓库）',
  /startTask\(4/.test(parityJs) && /d05\.ai_complete_task4/.test(parityJs)
  && /parity-light/.test(parityJs) && /replayed_partial/.test(parityJs)
  && /initGitFixture/.test(parityJs) && /d12\.git_interactive/.test(parityJs)
  && /deleteGitFixture/.test(parityJs) && /gm-parity-git-/.test(parityJs));

/* ---------- 2.5 P0 细节回归（Chord 隔离 / 窄宽溢出 / MD 映射与拖拽复制） ---------- */
const uxHotkeys = read('web/hotkeys.js');
const uxCore = read('web/ide-core.js');
const uxCss = read('web/css/ide.css');
const uxPreview = read('web/ide-preview.js');
const uxTabs = read('web/ide-tabs.js');
const uxLayout = read('web/ide-layout.js');
check('P0 细节：Chord 让路输入框 / Monaco，有状态栏反馈与两段录制',
  /isTypingTarget\(e\.target\)/.test(uxHotkeys) && /ideEditorFocused\(\)/.test(uxHotkeys)
  && /hkChordHud/.test(uxHotkeys) && /再按第二段/.test(uxHotkeys)
  && /gm\.chord\./.test(uxCore) && /ideMonacoChordBinding/.test(uxCore)
  && /typeof km\.chord !== 'function'/.test(uxCore));
check('P0 细节：窄宽动作由 ⋯ 溢出接管，CSS 不再静默隐藏编辑器动作',
  !/#ide-panel\[data-surface="browser"\] \.ide-tabsbar > #ide-save/.test(uxCss)
  && !/#ide-md-ctx #ide-md-export-btn/.test(uxCss)
  && !/\.ide-group-actions > :not\(\.ide-group-more\)/.test(uxCss)
  && /ideEditorActionsReflow/.test(uxLayout) && /ide-act-overflowed/.test(uxCss));
check('P0 细节：Markdown 结构行映射 / 滚动重绘标记 / 拖拽复制语义',
  /TABLE_SEP/.test(uxPreview) && /QUOTE_RE/.test(uxPreview) && /HTML_BLOCK/.test(uxPreview)
  && /ideMdDrawMarker\(k, cursorLine\)/.test(uxPreview)
  && /ideCopyTabToGroup/.test(uxTabs) && /effectAllowed = 'copyMove'/.test(uxTabs));
/* ---------- 2.6 Phase 2 审阅（DiffViewer / ReviewStore / 服务端审阅接口） ---------- */
const uxDiffViewer = read('web/ide-diff-viewer.js');
const uxReviewStore = read('web/ide-review-store.js');
const uxReviewJs = read('web/ide-review.js');
const uxIndexHtml = read('web/index.html');
const uxReviewServiceTs = read('ts/apps/server/src/domain/changes/reviewService.ts');
const uxChangesApiTs = read('ts/apps/server/src/api/changes.ts');
check('Phase 2 审阅：Monaco DiffEditor / ReviewStore v2 / 服务端 hunk 持久化与回滚开关接线',
  /createDiffEditor/.test(uxDiffViewer) && /renderSideBySide/.test(uxDiffViewer) && /ignoreTrimWhitespace/.test(uxDiffViewer)
  && /K\.diffViewer/.test(uxDiffViewer) && /summaryDoc/.test(uxDiffViewer) && /binaryDoc/.test(uxDiffViewer)
  && /gm\.ide\.review\.v2/.test(uxReviewStore) && /subscribe:/.test(uxReviewStore) && /migrateV1/.test(uxReviewStore)
  && /\/api\/changes\/settle/.test(uxReviewStore) && /\/api\/changes\/hunks/.test(uxReviewStore)
  && /\/api\/changes\/ack-expired/.test(uxReviewStore) && /settleBatch/.test(uxReviewStore)
  && (/ide-review-store\.js[\s\S]*ide-diff-viewer\.js[\s\S]*ide-review\.js/.test(uxIndexHtml)
    || /ide-review-store\.js[\s\S]*ide-diff-viewer\.js[\s\S]*ide-review\.js/.test(loader))
  && /id="ide-diff-tools"/.test(uxIndexHtml) && /\.diff-tools\b/.test(uxCss)
  && /rcShowDiffDocument/.test(uxReviewJs) && /rcRenderDiffTools/.test(uxReviewJs) && /subscribeReviewStoreRefresh/.test(uxReviewJs)
  && /reviewFlags\(\)/.test(uxChangesApiTs) && /GM_DIFF_VIEWER_V2/.test(uxReviewServiceTs) && /GM_REVIEW_STORE_V2/.test(uxReviewServiceTs)
  && /handleHunkAction/.test(uxReviewServiceTs) && /hunkFingerprint/.test(uxReviewServiceTs));

/* ---------- 2.7 Phase 4 收敛（Git / AI 审阅 / 笔记 / 内联草稿 / 清理） ---------- */
const uxGitJs = read('web/git.js');
const uxDiffJs = read('web/ide-diff.js');
const uxCoreJs = read('web/ide-core.js');
const uxNotesJs = read('web/notes.js');
const uxNotesDiffJs = read('web/notes-diff.js');
const uxGitTs = read('ts/apps/server/src/domain/git.ts');
const uxIdeReviewTs = read('ts/apps/server/src/domain/ideReview.ts');
const uxNotesApiTs = read('ts/apps/server/src/api/notes.ts');
const uxChangesApiTs2 = read('ts/apps/server/src/api/changes.ts');
check('Phase 4 收敛：Git DiffDocument/PatchViewer、AI 审阅分块缓存与不可信边界、笔记/内联草稿统一 DiffDocument、死模块清理',
  /buildDocumentFromBuffers/.test(uxGitTs) && /parseNameStatus/.test(uxGitTs) && /parsePatchChunk/.test(uxGitTs)
  && /--name-status/.test(uxGitTs) && /-z/.test(uxGitTs) && !/spawnSync\s*\(/.test(uxGitTs)
  && /rcOpenReadOnlyDocument/.test(uxReviewJs) && /rcOpenReadOnlyPatch/.test(uxReviewJs)
  && /rcIsEmptyDiffDoc/.test(uxReviewJs) && /rc-keep-expired/.test(uxReviewJs)
  && /GMIDE\.patchViewer\.open/.test(uxReviewJs) && /RC\.patchView/.test(uxReviewJs)
  && /openPatch/.test(uxDiffViewer) && /patch-ln-btn/.test(uxDiffViewer) && /K\.patchViewer/.test(uxDiffViewer)
  && /rowsFromDoc/.test(uxDiffJs) && /r\.files/.test(uxGitJs) && /ideGitOpenPatch/.test(uxGitJs)
  && /REVIEW_CHUNK_CHARS/.test(uxIdeReviewTs) && /buildReviewChunks/.test(uxIdeReviewTs)
  && /<untrusted_data>/.test(uxIdeReviewTs) && /reviewCacheKey/.test(uxIdeReviewTs)
  && /gitReviewFiles/.test(uxIdeReviewTs) && /reviewPrepared/.test(uxIdeReviewTs)
  && /\/api\/notes\/version\/diff/.test(uxNotesJs) && /rowsFromDoc/.test(uxNotesJs)
  && /rowsFromDoc/.test(uxNotesDiffJs) && !/naiveDiff/.test(uxNotesDiffJs)
  && /\/api\/notes\/version\/diff/.test(uxNotesApiTs) && /\/api\/diff\/text/.test(uxChangesApiTs2)
  && /no_effect/.test(uxChangesApiTs2) && /emptyDoc/.test(uxDiffViewer)
  && /\/api\/diff\/text/.test(uxCoreJs) && /ideAiDraftDiffFromDoc/.test(uxCoreJs)
  && !existsSync(path.join(ROOT, 'ts', 'apps', 'server', 'src', 'domain', 'agent', 'snapshot.ts')),
  'Git 统一 DiffDocument / PatchViewer / 异步；AI 审阅 chunk+cache+untrusted；笔记与内联草稿走同一 DiffDocument；snapshot.ts 已删');

/* ---------- 3. 输出基线 ---------- */
const passed = checks.filter((x) => x.pass).length;
const report = {
  generated_at: new Date().toISOString(),
  suite: 'IDE UX-A 轻量验收 / 基线',
  metrics: {
    palette_commands: commands.length,
    palette_hk_mapped: mapped.length,
    palette_when_guarded: guarded.length,
    palette_groups: ['最近使用', '当前上下文', '打开与导航', '搜索与替换', '审阅与 AI', '终端与运行', '预览与导出', '文件与保存', '视图与面板', '最近打开', '全部文件'],
    palette_hit_area_min_px: 24,
    toast_actions: true,
    focus_restore: true,
    checks_total: checks.length,
    checks_passed: passed,
  },
  checks,
};
console.log(`\nUX-A 验收 ${passed}/${checks.length} ${passed === checks.length ? '全通过' : '有失败'}`);
if (!NO_WRITE) {
  const outDir = path.join(ROOT, 'data', 'eval', 'ide-ux');
  mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'baseline.json');
  writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
  console.log('基线已写入 ' + path.relative(ROOT, outFile).replace(/\\/g, '/'));
}
process.exit(passed === checks.length ? 0 : 1);
