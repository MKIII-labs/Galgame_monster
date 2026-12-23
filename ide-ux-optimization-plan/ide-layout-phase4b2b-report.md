# IDE 富视图按分组实例化（Phase 4B2b：PDF 阅读器）交付报告

- 生成日期：2026-12-23
- 范围：按用户确认的实例粒度（「按分组实例」）完成 PDF 阅读器的多实例工厂化与 IDE 分组接线；左右分组各自拥有独立 Reader 实例，可同时显示两份不同 PDF。同一分组内切换不同 PDF tab 仍沿用原有“重新打开文档”语义（不做每 tab 常驻 pdf.js 文档缓存）。
- 前置：Phase 4A（Tab/Item 模型层）、Phase 4B1（MD + Review 按分组实例）、Phase 4B2a（浏览器按分组实例）已交付并通过门禁。

## 1. 目标与结果

1. **阅读器工厂化（state + 子模块 + reader.js）**
   - `web/reader/state.js`：新增 `createState(root, gid)` 按实例生成 `rd / render / transRender / sel / find / thumb`；阅读偏好 `prefs` 仍为跨实例共享（localStorage 持久化）；`applyPrefs(root, RD)` 按实例根节点/状态应用，并兼容顶栏被搬进 tabsbar 后的控件查询。
   - `web/reader/zoom.js` / `find.js` / `thumbs.js` / `glossary.js` / `export.js`：由全局 IIFE 改为 `RDR.makeZoom/makeFind/makeThumbs/makeGlossary/makeExport(ctx)` 实例工厂，闭包只访问本实例状态、`$` 与 hooks；查询全部落回本实例 root / 顶栏。
   - `web/reader.js`：IIFE 主体收进 `RDR.createInstance(gid)`，每个实例独立持有 `RD`（文档/页码/缩放/翻译/批注视图）、渲染队列、选区/查找/缩略图状态、root 与 `.rd-bar` 引用；`ensureRoot()` 懒创建实例 root（左组 `#rd-root`、右组 `#rd-root-right`，均带 `data-rd-gid`，顶栏 `.rd-bar[data-rd-gid]`）。
   - 实例作用域查询：`$` 默认查本实例 root，找不到再回退本实例 `.rd-bar`（顶栏搬进 tabsbar 后仍可命中）；`rdQ`/`rdQA` 同理，不再用全局 `.ide-tabsbar .rd-bar`；实例内挂载目标改为 `ideGroupWrap(gid)`；全屏/退出按实例 root 的 `rd-fullscreen` 计算；`#ide-panel.rd-reading` 按是否存在可见的 `.rd-root.rd-in-editor` 计算。
   - 全局事件隔离：每实例 `document` keydown（`onKey`）按「焦点/事件在自身 root 或自身全屏」守卫；`SelKit` 适配器按实例注册 `reader-left` / `reader-right`；批注提示/弹层、分隔条拖拽、菜单外点收起等使用实例 root 作用域；关闭某实例只收起属于本文档的 AskKit 浮层。全屏回推（`gmWin.onFullScreen` / `fullscreenchange`）在模块级注册一次，路由到全屏实例或活动分组实例。
2. **`window.Reader` 多实例门面**
   - `open(rel, opts)`：`opts.group` / `opts.gid` 指定分组，否则取 IDE 活动分组；`close(gid)` 关指定实例，`close()`/`closeAll()` 关闭所有已打开实例；`isOpen(gid)`（不传参为任意实例是否打开）、`isOpenAny()`、`current(gid)`（不传参为活动分组）、`root(gid)`、`instance(gid)`、`applyPrefs()`（遍历全部实例）。
   - `RDR.instances` / `RDR.getInstance` / `RDR.activeGid` 暴露给调试与测试。
3. **IDE 分组接线**
   - `web/ide-core.js`：`openPdfItem(rel)` 改为按当前分组实例查询 root / `Reader.current(gid)`，调用 `Reader.open(rel, { group: g.id })`；打开普通代码文件与 `ideActivate` 切回代码 tab 时只关闭当前分组的阅读器（不影响另一栏 PDF）；关闭 PDF tab 且无任何分组仍打开该文件时，按 `Reader.current(gid) === rel` 关闭对应实例。
   - `web/ide-tabs.js`：`ideSyncSurface` 遍历左右分组，把各实例自己的 `.rd-bar` 挂到本组 tabsbar（`in-tabsbar`），隐藏/关闭时移回自身 root；分屏开启时右组复制当前 PDF 并在右实例打开；合栏时关闭右实例、右组正在阅读的 PDF 由左组实例接着打开，左组若已有自己的 PDF 且右组未开阅读器则保持左组活跃项与阅读器一致；`ideClearEditor` 按分组 root 关闭对应实例。
   - `web/ide-preview.js`：浏览器原生面板遮挡判断改为按分组：只有同分组编辑区（或全屏/body）里的阅读器才遮挡该组浏览器预览，左右同时开 PDF 与网页不再互相挡。
   - `web/init.js`：护眼检查 `readerPanelOpen()` 改为任意实例打开即生效（`Reader.isOpenAny()` + `.rd-root:not(.hidden)` 回退）。
   - `web/ui-shell.js`：离开 IDE 模式时关闭全部阅读器实例（`Reader.closeAll()`）。
   - `web/activity-tracker.js`：分类判断改为任意 `.rd-root.rd-ws` 可见即视为阅读。
4. **回归修复（本次改动期内）**
   - 顶栏搬进 tabsbar 后 `applyPrefs` 查不到 `.rd-zlabel` 等顶栏控件，导致缩放百分比不刷新——已让 `applyPrefs` 同时查询实例自己的 `.rd-bar`。
   - 打开实例时 root 尚为 hidden 导致 `#ide-panel.rd-reading` 可能未置上——`mountReaderHost` 按本次挂载宿主类补齐。
   - 动态节点 id 冲突（重试按钮 / 原文块 id）改为实例作用域 class / 带 gid 前缀，避免左右实例重复 id。

## 2. 修改文件

- `web/reader.js`：`RDR.createInstance(gid)` 工厂化、实例 root / `.rd-bar` 作用域查询与事件守卫、`window.Reader` 多实例门面、全屏同步一次性注册、`applyPrefs` 顶栏兼容、动态节点隔离。
- `web/reader/state.js`：`createState(root, gid)`、`applyPrefs(root, RD)` 按实例应用、`pageSize(n, RD)`、共享 prefs 保留。
- `web/reader/zoom.js`、`find.js`、`thumbs.js`、`glossary.js`、`export.js`：改为实例工厂，查询/状态全部走实例上下文。
- `web/ide-core.js`：`openPdfItem` 分组化、代码打开/切 tab 仅关当前组阅读器、关闭 PDF tab 按实例清理。
- `web/ide-tabs.js`：`ideSyncSurface` 按分组同步阅读器顶栏；`ideSplitToggle` 分屏/合栏的阅读器实例处理；`ideClearEditor` 分组清理。
- `web/ide-preview.js`：`ideBrowserBlocked(gid)` 按分组判断阅读器遮挡。
- `web/init.js`、`web/ui-shell.js`、`web/activity-tracker.js`：任意实例打开/关闭与离开 IDE 时清理。
- `scripts/ide_layout_budget.mjs`：新增第二份最小 PDF 夹具 `paper2.pdf` 与 `pdf_per_group_instances` 探针（左右实例不同节点、各自挂在本组、可同时显示不同文档与独立顶栏）。
- `scripts/ide_parity.mjs`：新增最小 PDF 夹具（`paper1.pdf` / `paper2.pdf`）与 `d10.reader_dual_group`（单实例打开、分屏双实例不同文档、右组缩放不影响左组、合栏后左组接着显示右组 PDF 且右组顶栏归位/实例关闭）；检查数 108→109。
- `scripts/check_ide_ux.mjs`：新增 Phase 4B2b 静态检查（实例工厂 / 多实例门面 / 分组接线 / 新探针），UX 67→68。
- `scripts/ide_ci_baseline.json`：LOC 14,941→14,967（budget 只计 `web/ide-*.js` 等 IDE 文件，阅读器文件不在该范围），UX 67→68，parityChecks 108→109；补充 4B2b 说明。

## 3. 验证

- `node scripts/check_web_syntax.mjs`：148 文件通过。
- `node scripts/ide_layout_budget.mjs --out data/eval/ide-ux/layout-phase4b2b-probe.json`：**PASS**；五种表面 2 层 / 81px、25 响应式格 ok、命令面板与 header a11y 全通过；`pdf_per_group_instances=true`（`pdfPerGroup: { pdfPerGroup: true }`），控制台未知 0。
- 隔离服务器 `node scripts/ide_parity.mjs`：**109/109 通过，0 失败，1 跳过**；新增 `d10.reader_dual_group` PASS（单实例=true、双实例=true、独立缩放=true（左 100%/100% 保持不变 · 右 100%→115%）、合栏=true）；`p5.focus_return_matrix`、浏览器双组/清理、MD/审阅/导出/终端等全通过；控制台 0 / 运行时未知 0。
- `node scripts/check_ide_ux.mjs`：**68/68**（并刷新 `data/eval/ide-ux/baseline.json`）。
- `node scripts/check_ide_ci.mjs --require-parity`：**27/27 通过**（预算 LOC 14,967、UX 68/68、parity 109/109、跳过 1/1）。
- 隔离 Electron `node scripts/ide_desktop_check.mjs`：**PASS**（真实 WebContentsView 静态与本地 HTTP 反代渲染正常，未知错误 0，真实 data 未改动）。
- 额外隔离 headless 调试（临时脚本，已清理）：验证左右 `#rd-root` / `#rd-root-right` 为两个不同节点、各自顶栏 `.rd-bar[data-rd-gid]` 位于本组 tabsbar、右组切 `paper2.pdf` 时左组保持 `paper1.pdf` 且 canvases 各自渲染、右组缩放 115% 时左组保持 100%、关闭右组 PDF tab 回落到右组另一 PDF、合栏后左组显示右组当前 PDF 且右组 root/顶栏隐藏归位、切代码文件关闭当前组阅读器后再打开 PDF 正常。
- 说明：翻译逐段 SSE、AI 问答/批注浮层仍为会话级共享能力（AskKit 单弹层同时只服务一组），本轮未做自动化端到端翻译/批注双实例并发测试；真实 Electron 中双 PDF 同屏渲染由 headless 布局/parity 覆盖逻辑与隔离 Electron 单页渲染分别验证，未做桌面双 PDF 实机脚本。

## 4. 仍未做 / 边界

- 同一分组内多个 PDF tab 仍共用该组一个 Reader 实例：切到另一个 PDF tab 会重新打开文档（不保留切走 tab 的页码/缩放/译文渲染缓存）；按分组实例粒度不做每 tab 常驻 pdf.js 文档缓存。
- AskKit 问答面板 / 批注浮层为全局单弹层，同一时刻只跟随一个分组/文档；翻译任务中心 `reader-translate` 仍使用固定任务 id，两个分组同时发起翻译会互相覆盖任务条状态（服务端各自翻译流按实例 RD 隔离，不串结果）。
- 全屏阅读一次只作用于主动触发的那个实例；持久化 `rd_fullscreen` 仅左组首次创建时恢复（避免两个实例同时全屏）。
- README 与历史 Phase 3 / 4B / 4B2a 报告中的边界描述（“阅读器仍单例”）待 push 前统一更新。
