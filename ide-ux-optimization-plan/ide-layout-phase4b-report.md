# IDE 富视图按分组实例化（Phase 4B1：MD + Review）交付报告

- 生成日期：2026-12-23
- 范围：按用户确认的 B1 拆分，先完成 Markdown 预览与 Diff/审阅中心的按分组实例化；Browser / Reader 保持现有单例宿主，待 B2（Electron 桥多面板 + reader 工厂化）。
- 前置：Phase 4A（Tab/Item 模型层）已交付并通过门禁。

## 1. 目标与结果

1. **Markdown 预览按分组实例**
   - 左组沿用原 `#ide-md` / `#ide-md-toc` / `#ide-md-state` / `#ide-md-body` DOM；右组首次使用时克隆为 `#ide-md-right`（清除 ID，内部 `.ide-md-toc/.ide-md-state/.ide-md-body` 查询），插入右侧 `.ide-editor-wrap`，**不再在分组间移动节点**。
   - 渲染状态从全局 `S.md` 改为每组 `g.mdState`（`mdStateOf(gid)`：timer/seq/status/error/cacheKey/lastRel/lastLog）；缓存键、滚动位置、TOC 渲染、loading/error 卡片、错误重试、文件删除清理、会话重置均按分组；左右可同时预览同一或不同 Markdown 文件。
   - TOC/锚点/外部点击关闭改为每组绑定（`ideMdBindGroup(gid)`，`mdPart(gid, part)` / `mdBoxEl(gid)` 辅助）；`ideSyncSurface` 改用 `.ide-md` 选择器识别左右表面。
2. **Diff / 审阅中心按分组实例**
   - 左组沿用原 `#ide-diff` / `#review-center`；`rcEnsureGroupDom('right')` 从左侧模板克隆 `#ide-diff-right` 到右侧编辑区，剥离 `id` 并写入 `data-rcid` 映射；若左侧审阅条已挂到 tabsbar，克隆时补回干净 `.review-bar`。
   - `RC` 改为 Proxy：`gid` 之外的所有视图状态（open/surface/mode/seq/editor/model/doc/summary/hunkIdx/annos/busy 等）按 `left/right` 分开存于 `RC_VIEWS`；审阅队列与队列索引仍为会话级共享。`rcEl(id)` 对右组按 `[data-rcid]` 查询，左组保持原 ID。
   - 左右审阅按钮同时绑定（`ideReviewBindGroup`）；点击/聚焦某组审阅区自动 `ideSetActiveGroup` 并切换 RC 组上下文；`ideSyncReviewBars()` 按组把 `.review-bar` 挂到各自 tabsbar（或收回各组 `review-center` / modal）；`ideAdoptRichNode('diff')`、`ideApplyGroupView` 改为按组切换 `.ide-diff` 显隐，不再搬动 `#ide-diff` / `#review-center`。
   - `rcMount('modal')` 仍可把当前组的审阅中心移入 modal，关闭时归位到该组 `.ide-diff`。
3. **保持边界**
   - `#ide-preview`（浏览器）与 `#rd-root`（PDF 阅读器）仍为单例宿主，由 `ideAdoptRichNode` / `reader.js` 在分组间挂载；B2 再处理 Electron WebContentsView 多面板与 `reader.js` 多实例状态。

## 2. 修改文件

- `web/ide-preview.js`：MD 按组 DOM/状态 helpers（`mdGid` / `mdBoxEl` / `mdPart` / `mdStateOf` / `ideMdBindGroup`）；`mdRender`、`ideMdShowContent/HideContent/Discard/CloseTab/OpenTab/Schedule`、`mdRetry`、`mdRenderBody`、`ideMdTocRender/Toggle`、导出、文件删除/会话重置等改为按组。
- `web/ide-review.js`：`RC_VIEWS` + Proxy、`rcSetGroup/rcGid`、`rcEnsureGroupDom`、`rcEl` 右组映射、`rcBarEl`、`ideSyncReviewBars`、`rcCloseMore`/`rcMount`/`rcOpenSurface`/`ideReviewKeydown` 适配、按组绑定 `ideReviewBindGroup`，审阅条按组管理。
- `web/ide-core.js`：`ideAdoptRichNode('diff')` / `ideApplyGroupView` 按组 `.ide-diff`；`ideSetActiveGroup` 同步 `rcSetGroup`；会话重置清理 `mdState`。
- `web/ide-tabs.js`：`ideSyncSurface` 使用 `.ide-md` / `.ide-diff` 并调用 `ideSyncReviewBars`（移除单例审阅条搬运旧逻辑）。
- `scripts/ide_layout_budget.mjs`：新增 4B 分组成员探针（`perGroup.mdPerGroup` / `reviewPerGroup`）与检查项 `md_per_group_instances` / `review_per_group_instances`；同时验证左右 `.ide-md` / `.ide-diff` 为不同节点、各自 tabbar 审阅条与各自标题节点。
- `scripts/check_ide_ux.mjs`：EditorItem 静态检查扩展 MD/Review 按组 helpers。
- `scripts/ide_ci_baseline.json`：LOC 14,426→14,610，addEventListener 100→101（其他计数持平）；补充 4B1 说明。

## 3. 验证

- `node scripts/ide_layout_budget.mjs`：**PASS**；五种表面 2 层 / 81px、25 响应式格全 ok；`md_same_tab_item`、`pdf_real_tab_item`、`md_per_group_instances`、`review_per_group_instances` 全通过（左右 MD / Review 为独立 DOM 且各自审阅条在本组 tabsbar，`mdPerGroup=true`、`reviewPerGroup=true`）。
- `node scripts/check_ide_ux.mjs`：66/66。
- 隔离服务器 `node scripts/ide_parity.mjs`：**107/107 通过，0 失败，1 跳过**（MD/审阅/浏览器/分屏/工作区恢复等全通过，控制台未知错误 0）。
- `node scripts/check_ide_ci.mjs --require-parity`：27/27。
- 隔离 Electron `scripts/ide_desktop_check.mjs`：**PASS**（见运行输出：真实 WebContentsView 渲染正常、未知错误 0、真实 data 未改动）。

## 4. 仍未做（B2）

- 浏览器 `#ide-preview` 仍单例，Electron builtin-browser 单 panel/活动页；阅读器 `#rd-root` 与 `RD` 单例状态未拆实例（多个 PDF tab 可存在，切换不同文档会重开）。
- 弹窗式审阅中心仍共享同一个 modal DOM（一次只显示当前组审阅）；审阅队列为全局会话级（符合业务，不是视图状态）。
- README 与旧 Phase 3 报告的历史边界描述待 push 前统一更新。
