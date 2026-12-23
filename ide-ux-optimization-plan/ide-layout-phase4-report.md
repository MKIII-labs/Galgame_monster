# IDE EditorItem 模型层（Phase 4A）交付报告

- 生成日期：2026-12-23
- 范围：用户确认先做「A. Tab/Item 模型层」，B（`#ide-md/#ide-diff/#ide-preview/#rd-root` 按分组实例化）留待后续。
- 依据：`ide-ux-optimization-plan/ide-layout-research-20261223.html` §4.1 EditorItem 模型、§4.5 关闭/分屏语义。

## 1. 目标与结果

把 Phase 2/3 留下的 tab/关闭语义边界补完：

1. **Markdown 预览 = 同一文件 tab 的 viewMode**：不再有独立的 `.ide-tab-mdprev` 伪预览页签；文件 tab 在编辑 / 预览 / 并排下始终唯一且激活。新增 `g.mdEditMode` 区分「用户明确进入编辑」与「临时切走导致预览隐藏」：前者点 tab 保持编辑，后者点回 tab 自动恢复预览（沿用同一预览 DOM 与滚动位置）。`Ctrl+W` / 标签关闭 = 关闭整个 item（连带清理预览），`⋯ → 关闭预览` 仅回到编辑视图、不关闭文件 tab。
2. **PDF 成为正式 editor tab**：`openIdeFile('*.pdf')` 走 `openPdfItem()`，将 PDF 加入当前分组 `g.tabs`、设置 `open/activeItem`、渲染普通 `.ide-tab` 并激活阅读器；删除 `#rd-ide-tab` 伪标签及其 CSS（含 `rd-reading` 时压暗激活标签的规则）。点击 PDF tab 激活/重开阅读器；切到代码 tab 仅收起阅读器但保留 PDF tab；关闭 tab 才移除 item 并在无其他分组打开时关闭阅读器；PDF 保存由 `saveIdeFileAt` 拒绝写入，状态栏显示 `PDF`。`Reader.current()` 暴露当前文档用于避免重复打开。
3. **浏览器页面成为 editor tab**：`GMIDE.preview.browserTabs()` 返回桥接页签快照（无 Electron 桥时返回 `null`，不创建虚拟 tab）。`ideBrowserItemsSync()` 把桥页面同步成 `browser:<bridgeTabId>` item：归属浏览器宿主所在分组、标题/icon(globe)/loading 状态、关闭/中键/右键菜单（关闭/关闭其他/关闭右侧/全部关闭/复制网址）、同组拖拽排序与跨分组移动；点击 tab 调用 `activateBrowserItem()` 选择对应桥页并显示浏览器宿主；关闭最后一个页面自动收起浏览器并激活相邻 item。浏览器头部的关闭按钮改为关闭当前页面 item；直接切到文件 tab 时仅隐藏浏览器宿主，浏览器页签保留在标签栏。
4. **统一关闭 / 分屏语义**：新增 `state.ideActiveItem` getter（`g.activeItem || g.open`）；`renderIdeTabsGroup` / `ideSyncTabsActive` / `ideCycleTab` / `Ctrl+W` / 键盘 Delete / 右键「关闭其他/右侧/全部」按 item id 分派（文件、PDF、浏览器、MD viewMode）；分屏合栏会带回右侧 active item（含浏览器页签），移动标签支持浏览器 item；工作区快照保存时过滤 `browser:` 虚拟 item（浏览器恢复仍走 `preview.browser`）。

## 2. 修改文件

- `web/ide-tabs.js`：item helpers（`ideIsBrowserItem` / `ideActiveItemId` / `ideActivateItem` / `ideCloseBrowserItem`）、`ideBrowserItemsSync`、渲染与激活态、关闭/批量关闭/右键菜单/循环/快捷键/移动标签/分屏合栏/MD viewMode tab 点击、`ideSyncSurface` 接入浏览器同步。
- `web/ide-core.js`：`activeItem` 分组状态与 `state.ideActiveItem`；`openPdfItem()` 与 PDF 打开/激活/关闭/保存保护/状态栏；`ideActivate` 路由 PDF；`ideCloseTab` 浏览器分派；`ideCloseTabForce` active-item 判定与底层文件切换；会话重置清理 `activeItem/mdEditMode`。
- `web/ide-preview.js`：`browserTabsState` / `closeBrowserTab` / `activateBrowserItem` 导出；`browserRenderTabs` 触发 `ideBrowserItemsSync`；文件预览 URL→rel 映射；`browserHide` 激活态回落；浏览器关闭按钮关闭当前页面 item；`ideMdShowContent` 重置编辑态；`ideMdDiscard/CloseTab` 新语义。
- `web/reader.js`：删除 `ensureReaderTab/removeReaderTab` 与合成 PDF 标签逻辑；暴露 `Reader.current()`。
- `web/css/ide.css`、`web/css/reader.css`：移除 `.rd-ide-tab` / `ide-tab-mdprev` 相关规则，新增 `.ide-tab-browser .ic` 样式与图片/浏览器 tab 图标样式。
- `web/ide-workspace.js`：快照保存过滤浏览器虚拟 item。
- 门禁/测试：`scripts/ide_layout_budget.mjs` 增加 `legacyTabs` / `activeTabPath` 与 `md_same_tab_item` / `pdf_real_tab_item` 断言；`scripts/check_ide_ux.mjs` 新增 EditorItem 静态检查（65→66 项）；`scripts/ide_parity.mjs` 在浏览器现有用例中补充浏览器 item tab 断言（无新增检查数）；`scripts/ui_smoke.mjs` 更新 PDF tab 断言到真实 tab；`scripts/ide_ci_baseline.json` 更新 LOC 14,426 / core 顶层函数 199 / addEventListener 100 / UX 66。

## 3. 验证

- `node scripts/ide_layout_budget.mjs`：PASS，五种表面 2 层 / 81px、25 响应式格全 ok；`md_same_tab_item`、`pdf_real_tab_item`、`legacy_dom_removed` 通过。
- 隔离 headless 自定义检查（MD/PDF）：`mdTabs=[code.js,note.md]` 无伪页签；编辑视图下 tab 仍激活 note.md；切走再切回自动恢复预览；PDF 打开为正式 tab、无 `#rd-ide-tab`、关闭 tab 后阅读器隐藏且激活回相邻文件——PASS。
- `node scripts/ide_parity.mjs`（隔离服务器）：**107/107 通过，0 失败，1 跳过**；`d10.browser_lifecycle` 浏览器 tab=true、`d10.browser_state_restore` 页签保留=true/浏览器页签激活=true、`d10.browser_close_cleanup` 清理后无浏览器 item tab。
- `node scripts/check_ide_ux.mjs`：66/66。
- `node scripts/check_ide_ci.mjs --require-parity`：27/27。
- 隔离 Electron `scripts/ide_desktop_check.mjs`：**PASS**（真实 WebContentsView 静态与本地反代渲染正常、未知控制台错误 0、真实 data 未改动；p95 key 9.3 / skeleton 2.2 / editable 16 / tab 19.2 / palette 5.5 / filter 4.6 / preview 3.9ms）。

## 4. 仍未做（Phase 4B 边界）

- `#ide-md` / `#ide-diff` / `#ide-preview` / `#rd-root` DOM 仍是单例节点在分组之间移动（同一富视图类型不能同时在左右两组显示）；阅读器仍持单个 `RD` 文档状态（多个 PDF tab 可存在，但切换不同文档会重新打开，不保留各自翻译/滚动全量状态）；Electron 仍只有单个 WebContentsView（浏览器 item tab 归属宿主分组）；审阅仍未成为独立 item tab；窄屏动作迁移仍按 Phase 3 现状。README 仍待 push 前统一更新。
