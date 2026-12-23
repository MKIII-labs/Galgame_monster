# IDE 富视图按分组实例化（Phase 4B2a：浏览器）交付报告

- 生成日期：2026-12-23
- 范围：按用户确认的 B2a 拆分，先完成内置浏览器预览（`#ide-preview` + Electron builtin-browser）的按分组实例；PDF 阅读器留待 B2b（`reader.js` 多实例工厂化）。
- 前置：Phase 4A（Tab/Item 模型层）与 Phase 4B1（MD + Review 按分组实例）已交付并通过门禁。

## 1. 目标与结果

1. **浏览器预览 DOM 按分组实例**
   - 左组沿用原 `#ide-preview`（内部 `#ide-preview-view/empty/state/console*`）；右组首次使用时由 `pvEnsureRight()` 克隆为 `#ide-preview-right`，剥离内部 ID 并写入 `data-pv` 映射（`PV_CONTENT_IDS`），插入右侧 `.ide-editor-wrap`，不再在分组间搬动节点。
   - `pvEl(id, gid)` 按分组解析控件；右组控制台按钮/关闭/发送与 mousedown 激活已绑到右组（`pvBindGroup('right')`）；头部工具条 `#ide-browser-ctx` 仍为共享 chrome，由 `ideSyncSurface` 挂到当前分组 tabsbar。
2. **浏览器视图状态按分组拆分**
   - `S.browser` 改为 Proxy：`shownRel/target/lastAttempt/status/error/pick/seq/loadTimer/startedAt/lastPanel/localLogs/tabId` 作为视图字段路由到 `sbViews.left/right`；`state/base/rel/urlRel/owners/logsByTab` 保持会话级共享。
   - 辅助：`browserGidOf` / `browserViewOf` / `browserOwnersState` / `browserViewTabId` / `browserEnsureGroupDom`；`browserApplyState`、`browserSetStatus`、状态卡渲染、日志列表与清理、重试/超时/隐藏/切视图等按组计算。
   - 切组时 `ideSetActiveGroup` 调用 `idePreviewOnGroupActivated(gid)`：同步该组 `tabId`、桥接全局 activeTab、刷新该组状态卡/日志/面板；`activateBrowserItem` 写回 owners。
3. **页签归属与分屏语义**
   - `ideBrowserItemsSync` 改为按 `owners`（`tabId → left/right`）分配 `browser:<id>` editor item，左右 tabsbar 各自渲染与激活，不再把浏览器 item 收拢到单一宿主组；空标签状态（地址栏入口）不再误收起预览，仅当本组正在显示的最后一个浏览器页签被关闭时收起该组预览。
   - `idePreviewOpenToSide` 把当前显示的浏览器页签归属/`tabId`/`target` 一并转移到目标分组；`idePreviewOnSplitCollapse` 将右组归属的页签全部并回左组并隐藏右侧面板；`idePreviewOnViewChange` / `browserHide` 保持每组独立 `lastPanel` 去重。
   - `browserApplyState` 在跨组 activeTab 时避免抢占另一分组正在显示的页签归属（`ownerShowing` 守卫）。
4. **Electron builtin-browser 多面板**
   - `desktop/builtin-browser.js` 新增 `panels = new Map()`（`panelId → {visible,x,y,width,height,tabId}`）；`browser:panel` 带 `panelId` 时写入 panels 并保留旧 `panel` 单例兼容（无 panelId 时仍走旧逻辑）。
   - `applyLayout()` 遍历 legacy panel 与各可见 panels 独立设置对应 WebContentsView 的 bounds/visible；`anyPanelVisible()` / `tabShownInPanel()` 用于 `state().visible`、日志推送与 `reveal()`；`closeTab` 在 tabs 为空时清理 panels，`stop()` 清空 panels。
   - 渲染侧 `browserPanelFor(api, gid)` 按组发送 `{ visible, panelId, tabId, x, y, width, height }`；未使用过且隐藏的右组不主动发送；`ideBrowserSyncBounds` 循环左右两组。
5. **顺带修复**
   - 空浏览器页签时加载/预览视图被误切回编辑器（导致浏览器生命周期用例状态卡不可见）——改为按“被关闭的激活页签”判断。
   - 预览错误卡关闭后焦点落回 body（编辑器被预览视图遮挡时 `ed.focus()` 无效）——改为优先焦点回编辑器，失败则焦点回到所属 `.ide-preview/.ide-md` 容器（`tabindex=-1`）。
   - 预览加载时 `browserActiveTab` 对活动组只在活动桥页签无主或属于本组时解析，避免右组加载前短暂显示左组页签。

## 2. 修改文件

- `web/ide-preview.js`：`S.browser` Proxy 与按组视图字段、`pvEnsureRight` / `pvBindGroup` / `pvEl`、`browserPanelFor` / `ideBrowserSyncBounds`、`browserOwnersState` / `browserViewTabId` / `browserEnsureGroupDom`、按组状态/日志/渲染与 `idePreviewOnGroupActivated`、分屏归属转移、`browserApplyState` 归属守卫、错误卡焦点回退。
- `web/ide-tabs.js`：`ideBrowserItemsSync` 按 owners/分组同步 item 与激活项，空标签不误关预览、关闭最后显示页签收起；`ideActivateItem` 写回 owners。
- `web/ide-core.js`：`ideSetActiveGroup` 调用 `idePreviewOnGroupActivated(gid)`；`ideAdoptRichNode` / `ideApplyGroupView` 对 preview 使用按组 `.ide-preview`。
- `desktop/builtin-browser.js`：多面板 `panels`、`applyLayout` 逐面板布局、`anyPanelVisible`/`tabShownInPanel`、`browser:panel` 支持 `panelId`/`tabId`、关闭/停止清理。
- `scripts/ide_parity.mjs`：`d10.browser_side_split` 适配右侧克隆 DOM；新增 `d10.browser_dual_group`（左右组同时显示两个不同浏览器页签：双栏 DOM 可见、左右面板矩形不同且 tabId 对应、左右 tabsbar 页签归属与激活、owners 归属、合栏后右侧隐藏且两页签并入左组）；检查数 107→108。
- `scripts/check_ide_ux.mjs`：新增 Phase 4B2a 静态检查（浏览器按分组 helpers、桌面多面板），UX 66→67。
- `scripts/ide_ci_baseline.json`：LOC 14,610→14,941，addEventListener 101→102，UX 66→67，parityChecks 107→108。

## 3. 验证

- `node scripts/check_web_syntax.mjs`：148 文件通过。
- `node scripts/ide_layout_budget.mjs --out data/eval/ide-ux/layout-phase4b2a-probe.json`：**PASS**（五种表面 2 层 / 81px、25 响应式格全 ok、命令面板与检查全部通过，控制台未知 0）。
- 隔离服务器 `node scripts/ide_parity.mjs`：**108/108 通过，0 失败，1 跳过**；`d10.browser_lifecycle`（骨架/布局/浏览器 tab=true）、`d10.browser_state_restore`、`d10.browser_side_split`、`d10.browser_dual_group`（双栏可见/面板/页签/归属/合栏保持=true）、`d10.browser_close_cleanup`、`p5.focus_return_matrix` 全通过；控制台 0 / 运行时未知 0。
- `node scripts/check_ide_ux.mjs`：**67/67**（并刷新 `data/eval/ide-ux/baseline.json`）。
- `node scripts/check_ide_ci.mjs --require-parity`：**27/27 通过**（预算 LOC 14,941、UX 67/67、parity 108/108、跳过 1/1）。
- 隔离 Electron `node scripts/ide_desktop_check.mjs`：**PASS**（真实 WebContentsView 静态与本地 HTTP 反代渲染正常，未知错误 0，真实 data 未改动）。
- 说明：headless parity 中 `d10.browser_preview_electron` 仍为人工/桌面实机清单项（真实渲染由 `ide_desktop_check.mjs` 覆盖）；多面板同时显示两个不同页面在真实 Electron 中的人工双页验证未自动化（桌面脚本覆盖单页 WebContentsView 渲染，多面板布局逻辑由 parity mock 的面板矩形断言与单测式检查覆盖）。

## 4. 仍未做（B2b / 后续）

- PDF 阅读器 `#rd-root` / `RD` 仍为单例状态（多个 PDF tab 可存在，左右组不能同时各显示不同 PDF），需 `reader.js` 多实例工厂化与 `Reader` 按组状态，留待 B2b。
- 弹窗式审阅中心仍共享同一个 modal DOM（一次只显示当前组审阅）；审阅队列为全局会话级。
- 分屏合栏后若右侧显示的是另一浏览器页签，合栏保留左组当前页签并把右侧页签并入左侧页签列表（可切换），未做“右侧页签自动成为激活页签”。
- README 与历史 Phase 3 / 4B 报告中的边界描述（“浏览器仍单例”）待 push 前统一更新。
