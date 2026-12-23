# IDE 通用 Grid 编辑组与组头动作（Phase 4C）交付报告

- 生成日期：2026-12-23
- 背景：调研 VS Code Editor Groups / Editor Group Header 后，按用户选择「方案 B：完整 Grid 多编辑组」把原先围绕左右两栏、入口偏阅读器/预览的分屏，改成每组自带通用拆分按钮与组菜单的 1–4 编辑组布局。
- 前置：Phase 4A（EditorItem 模型）、4B1（MD/Review 按组实例）、4B2a（浏览器按组实例/多面板）、4B2b（PDF 阅读器多实例）均已交付。

## 1. 目标与结果

1. **split 树布局（1–4 个编辑组）**
   - 新增 `web/ide-layout.js`：布局树为 `leaf(gid)` / `branch(dir: row|col, children, sizes)`，最多 4 个编辑组；支持从任意组向右/向下/向左/向上拆分（`ideLayoutSplit`），沿树渲染嵌套 `.ide-layout-branch` + 动态 `.ide-split-resizer` 分隔条（纵横双向拖拽、双击平分、持久化）。
   - 左侧沿用原 pane DOM，右组沿用 `#ide-tabs-right` / `#ide-editor-right`，新增组 g3/g4 动态生成 pane（`#ide-tabs-g3` 等）；不在布局树中的组（如暂存 right）收进隐藏池 `#ide-pane-pool`，复用 pane 节点保留 Monaco / 富视图 DOM。
   - 拆分时复制源组当前编辑器（代码/MD/PDF）；空组关闭自动移出布局树；合并（Join）时迁移标签、viewStates、MD/浏览器预览视图与 PDF 阅读器状态并清理源组（含关闭实例/副本 DOM）。

2. **通用 Editor Group Header（每组一套）**
   - 每个组的 `.ide-tabsbar` 注入 `.ide-group-actions`：通用拆分按钮（点击向右拆分、`Alt+点击` 向下拆分；悬停提示列出两项快捷键）、`⋯` 组菜单；非左组还补齐运行 / Markdown 预览 / 网页预览 / 审阅 / 保存等上下文动作。
   - 组菜单：向右/向下拆分、在另一分栏打开预览（MD active）/复制当前编辑器到下一分组、关闭 Markdown 预览、合并到相邻分组、最大化/还原、锁定/解锁、布局：单组/两列/三列/两行/2×2 网格、关闭分组；复用统一 `#ide-ctxmenu` 与键盘导航。
   - 点击组内任意区域激活该组（mousedown capture）；组头动作按 `ideLayoutSyncGroupActions` 随当前文件刷新；窄容器查询按宽度渐进隐藏动作，保证 35px 条高不溢出。

3. **布局预设 / 最大化 / 锁定**
   - `ideLayoutApplyPreset`：`single` / `two-col` / `three-col` / `two-row` / `grid-2x2`（2×2 为两列、每列两行的嵌套 split 树）；组数不足时复制激活编辑器补齐，超出时合并多余组。
   - 最大化组：`state.ideMaxGroup` 下只显示该组（其余进隐藏池），树结构保留；组菜单显示「最大化分组 / 还原分组大小」。
   - 锁定组：新打开文件自动落到其它未锁定分组（VS Code Locked Editor Group 语义），组头/菜单显示锁定状态。
   - 兼容入口：`ideSplitToggle(true/false)` 保留（向右拆 / 全部并回左组），旧 `ideOpenToSide`、MD 并排、浏览器/PDF 侧边打开都改走通用 layout 拆分逻辑。

4. **富视图泛化到任意分组**
   - Markdown：`mdBoxEl` / `mdPart` 按任意 gid 克隆（`ide-md-<gid>`）。
   - 审阅中心：`RC_VIEWS` / `RC_DOM` 按任意 gid 动态创建（`ide-diff-<gid>` + `data-rcid`），`rcEl` 按本组 pane 范围查找（兼容审阅条挂到本组 tabsbar），`ideSyncReviewBars` 遍历所有组，新组移除时清理 DOM/视图。
   - 浏览器预览：`sbViews` / `pvEnsureGroup` / `pvEl` 按任意 gid 克隆（`ide-preview-<gid>`），owners / 面板同步 / 视图状态按 gid；`onGroupJoin` / `onGroupRemoved` 处理跨组合并与清理。
   - PDF 阅读器：`Reader.instances` 按任意 gid（root 为 `rd-root-<gid>`，left 仍为 `rd-root`），门面 `open/close/isOpen/current/root/instance` 接受任意合法 gid；`ideRdRootEl/ideRdRootId` 统一取根；分组移除关闭对应实例，合栏接续源组 PDF。
   - 浏览器原生面板遮挡按同分组判断，左右可同时开 PDF 与网页预览。

5. **命令与快照**
   - 命令面板新增：拆分向右/向左/向上/向下、合并到相邻组、关闭当前组、最大化/还原、锁定/解锁、布局：单组/两列/三列/两行/2×2 网格；保留 `Ctrl+\` 拆分/取消拆分。
   - 工作区快照 v1 扩展：`layout`（split 树）、`groups`（所有 gid 的 tabs/open/preview/locked）、`maxGroup`、任意 `activeGroup`；保留旧 `split.on/ratio/left/right` 字段与兼容恢复路径（旧 `patch({split})` 调用时优先采用 split.left/right）；恢复支持多组并创建对应 pane/编辑器。

6. **MD 私有 `⋯` 收口为单一组菜单**
   - 用户反馈 MD 工具栏同时出现 `#ide-md-more-btn` 与 Phase 4C 组 `.ide-group-more` 两个 `⋯`；确认非刻意设计后删除 `#ide-md-more-btn` / `#ide-md-more-menu`（含 `#ide-md-mode` / `#ide-md-close`）及 `ide-preview.js` 中对应绑定。
   - 原能力并入组菜单：MD 预览激活时显示「在另一分栏打开预览」，否则显示「复制当前编辑器到下一分组」（`ideLayoutCopyToNeighbor(gid)`：MD active 走 `ideMdOpenToSide`，单组先向右拆分，其余追加 active 到相邻叶组、不移动源标签）；「关闭 Markdown 预览」调用 `ideMdToggle(false)`。

7. **移除 Markdown「并排」模式（改用拆分编辑器）**
   - 删除 `#ide-md-split` 按钮、`mdSplit` 状态、`ideMdSetSplit`、`.ide-editor-wrap.md-split` 样式与对应绑定；Markdown 预览固定占满当前分组（`md-full`），编辑源码与预览并排改为跨组拆分（组 `⋯` →「在另一分栏打开预览」/ 命令 / 标签拆分）。
   - `ideMdSchedule(relIn)` 改为遍历所有 `mdActive && mdRel === relIn` 的分组调度渲染；左组编辑源码时，右组预览随模型变化实时刷新，补齐跨组预览与旧并排的行为差异。

8. **移除 Markdown 预览「目录」入口（仅 Markdown 使用）**
   - 确认 `#ide-md-toc-btn` / `.ide-md-toc` / `ideMdTocToggle` 仅用于 IDE Markdown 预览，聊天 / 笔记 `.md-toc` 与 PDF 阅读器目录各自独立；按用户选择删除 `#ide-md-toc-btn`、`#ide-md-toc` 按组 DOM、`ideMdTocRender` / `ideMdTocToggle`、目录样式、点击绑定与帮助文案。
   - Markdown 预览不再提供标题目录面板（正文内 `#` 锚点跳转与标题 id 生成保留）；聊天 `.md-toc` 与 PDF 目录不受影响。

9. **Markdown 标题栏图标按钮（对齐 VS Code）**
   - 查本机 VS Code 内置 `markdown-language-features`：编辑 Markdown 时 `editor/title` 导航区提供 `markdown.showPreviewToSide`（图标 `$(open-preview)`，`alt` 命令 `markdown.showPreview`，Alt+点击在当前分组打开）；预览态显示 `markdown.showSource`（图标 `$(file-code)` / 旧版 `$(go-to-file)`，打开源文件）；键位 `Ctrl+K V` 侧边预览、`Ctrl+Shift+V` 切换预览。本机额外安装的 Markdown 插件只贡献加粗/斜体/列表等动作，不提供该预视图标。
   - IDE 删除 `#ide-md-edit` / `#ide-md-view` 文本分段与 `.ide-seg`，复用每组标签栏的 `#ide-md-btn` / `.ide-ga-md` 图标按钮（眼睛图标 `#i-open-preview` 对齐截图）：源码态点击在侧边打开预览（Alt+点击在当前分组打开），预览态自动切为 `#i-file-code`「打开源文件」并点击返回源码；`ideMdSyncActionBtn` 同步左组与各克隆组图标/标题，`ideMdTitleAction` 统一处理点击。
   - 顺带修复 `ideMdOpenToSide` 未 `await` 异步 `ideLayoutSplit` 导致从源码态侧开时目标分组 ID 为 Promise、预览落到左组的问题。

## 2. 修改文件

- 新增 `web/ide-layout.js`：布局树、pane 管理、组头动作/菜单、`ideLayoutCopyToNeighbor`、拆分/合并/关闭/预设/最大化/锁定/分隔条拖拽/快照序列化恢复。非左组 `.ide-ga-md` 克隆改用眼睛图标按钮，图标/标题由 `ideMdSyncActionBtn` 同步、点击委托 `ideMdTitleAction(gid, { alt })`。
- `web/ide-core.js`：动态分组状态（`ideGroupSelsFor` / `ideCreateGroupState` / `ideRemoveGroupState` / `ideGroupIds` / `ideRdRootId/El`）、`openIdeFile` 锁定分流与任意 group 支持、打开/切回代码时按组关闭阅读器、布局初始化/同步动作接入、空组清理；编辑内容变更改调 `ideMdSchedule(rel)` 以跨组刷新预览；移除 `mdSplit` 状态与 `md-split` 类清理。
- `web/ide-tabs.js`：`renderIdeTabs` / `ideTabsBindGroup` / `ideTabsBindPane` 泛化到所有组、`ideSyncSurface` 按组搬运阅读器条、`ideBrowserItemsSync` 任意 owner gid、审阅条/阅读器条/点击激活泛化、`ideSplitToggle/ideOpenToSide/ideSplitBind` 委托新布局、`ideMoveTabToGroup` 泛化、工作区恢复支持 layout/groups 与旧快照兼容、标签右键新增拆分项。
- `web/ide-preview.js`：MD / 浏览器按任意 gid 克隆与清理、`onGroupJoin/onGroupRemoved`、侧边打开与分屏折叠泛化、浏览器面板遮挡按组；删除 MD 私有 `ide-md-close` / `ide-md-mode` 绑定；移除 MD 并排（`mdSplit` / `ideMdSetSplit` / `md-split` 类与绑定），`ideMdSchedule(relIn)` 遍历所有活动 MD 预览分组；移除 MD 目录（`ideMdTocRender/Toggle`、`mdPart('toc')` 与目录点击绑定）；按 VS Code 标题栏动作移除 MD 编辑/预览分段，新增 `ideMdSyncActionBtn` / `ideMdTitleAction` / `ideMdReturnToSource` 实现眼睛按钮（侧边 / Alt 当前组）与源文件图标切换，`ideMdOpenToSide` 改为 async 等待 `ideLayoutSplit`。
- `web/ide-review.js`：RC 视图/ DOM 按任意 gid 动态化、`rcEl` pane 范围查找、审阅条全组同步、组移除清理、绑定 per-gid。
- `web/reader.js`：实例表动态 gid、root id `rd-root-<gid>`、多实例门面接受任意 gid、全屏回推遍历所有实例。
- `web/ide-workspace.js`：schema 扩展 layout/groups/maxGroup + 任意 activeGroup 规范化、旧 split patch 兼容、抓取所有分组。
- `web/ide-palette.js`：新增 Grid/拆分/合并/最大化/锁定/布局预设命令。
- `web/index.html` / `web/css/ide.css`：加载 `ide-layout.js`、新增拆分图标 symbol、split 树/分隔条/组头动作/悬停提示/锁定指示/窄容器收拢样式，移除旧静态 resizer 与右组 ✕；删除 `#ide-md-more-btn` 与 `#ide-md-more-menu` 整块 DOM；删除 `#ide-md-split` 按钮与 `.ide-editor-wrap.md-split` 样式；删除 `#ide-md-toc-btn`/`#ide-md-toc` DOM、`.ide-md-toc*` 样式及帮助文案中的「目录」；删除 `#ide-md-edit`/`#ide-md-view` 与 `.ide-seg`，新增 `#i-open-preview` / `#i-file-code` symbol 并把 `#ide-md-btn` 改为图标按钮，帮助文案改为说明眼睛按钮操作。
- `scripts/ide_layout_budget.mjs`：新增 `gridLayout` 探针（组头按钮/Alt 向下/三组方向/组菜单 2×2/四组全头/最大化还原/锁定分流/快照/清理）与 `grid_layout_generic_groups` 检查；新增 `singleOverflowUi` 与「关闭 Markdown 预览」菜单断言；`md_split_layout` 替换为 `mdCrossGroup` 跨组预览探针与 `md_cross_group_live_preview`（验证无并排按钮、右组预览、左组编辑实时刷新、回单组）；`mdActions` 改为验证无编辑/预览分段、源码眼睛图标、Alt+点击当前组预览、预览态源文件图标、切回源码与导出菜单。
- `scripts/ide_parity.mjs`：新增 `d13.editor_grid_layout` parity（补齐验收 110 项），`menuOk` 断言组菜单含「关闭 Markdown 预览」且 `#ide-md-more-btn` 不存在；`d10.md_side_preview` 改为点击眼睛按钮并断言无 `#ide-md-split`、跨组实时刷新；`d10.md_preview_render` 断言目录入口已移除、无编辑/预览分段、源码/预览图标切换与切回源码。
- `scripts/check_ide_ux.mjs`：新增 Phase 4C 静态检查（69 项）并修正旧静态匹配到泛化后的函数名；追加无 `#ide-md-more-btn`、`关闭 Markdown 预览`、`ideLayoutCopyToNeighbor` 检查；改为断言无 `#ide-md-split` / 无 `.md-split`、`ideMdSchedule(relIn)` / `ideMdSchedule(rel)` 与 `md_cross_group_live_preview`；追加无 `#ide-md-toc` / `ideMdToc` / `.ide-md-toc`、无 `#ide-md-edit`/`#ide-md-view` / `.ide-seg`、`#i-open-preview`/`#i-file-code` 与 `ideMdTitleAction`/`ideMdSyncActionBtn` 检查。
- `scripts/ide_ci_baseline.json`：更新 LOC 16,157（MD 菜单收口、移除并排/目录、图标按钮重构后）、顶层函数 206、最长函数 127、innerHTML 98、addEventListener 106、UX 69、parity 110，并补充 4C、MD 菜单收口、移除并排/目录与图标按钮说明。

## 3. 验证

- `node scripts/check_web_syntax.mjs`：149 文件通过。
- `node scripts/ide_layout_budget.mjs --shots --out data/eval/ide-ux/layout-phase4c-probe.json`：**PASS**；五种表面 2 层 / 81px、25 响应式格全部 ok、header a11y 通过；`gridLayout` 全部 true（`headersOk/split2/bothHeaders/splitDownOk/colOk/menuOk/gridOk/allHeaders/maxOk/restoreOk/lockOk/snapOk/singleOverflowUi/finalLeaves=1`），菜单含「关闭 Markdown 预览」；`mdCrossGroup` 全部 true（`noSplitBtn/sideOpened/rightPreview/liveUpdated/singleAfter`）且 `md_cross_group_live_preview=true`；`mdActions` 全部 true（`segRemoved/sourceIcon/viewFull/previewIcon/editHidden/ctxStill/sourceIconBack/viewBack/menuOpened/menuClosed`）；控制台未知 0。
- 隔离服务器 `node scripts/ide_parity.mjs`：**110/110 通过，0 失败，1 跳过**；新增 `d13.editor_grid_layout` PASS（组头/双组/双组头/条高 35/Alt 向下/树方向/菜单/2×2/全组头/最大化/还原/锁定/快照全 true，`menuOk` 含「关闭 Markdown 预览」与无 `#ide-md-more-btn` 断言）；`d10.md_preview_render` PASS（`h1=Parity Preview Title toc已移除=true 无分段=true 源码按钮=true 预览按钮=true 切回源码=true 导出按钮=true/true`）；`d10.md_side_preview` PASS（`split=true rightMd=true 无并排=true 跨组实时=true`）；既有 MD/Review 按组、浏览器双组与合栏、PDF 双实例与合栏、工作区恢复、窄屏合并等全部通过；console=0 / runtime=0。
- `node scripts/check_ide_ux.mjs`：**69/69**。
- `node scripts/check_ide_ci.mjs --require-parity`：**27/27 通过**（LOC 16,157、innerHTML 98、addEventListener 106、parity 110/110、UX 69/69、跳过 1/1）。
- 隔离 Electron `node scripts/ide_desktop_check.mjs`：**PASS**（p95 key=8.5ms / skeleton=2.5ms / editable=19.9ms / tab=24.7ms / palette=5.4ms / filter=6.2ms / preview=4.1ms；真实 WebContentsView 静态与本地 HTTP 反代渲染正常；未知错误 0，真实 data 未改动）。
- 额外隔离 headless 验证：4 组连续拆分（left→right→g3 向下→g4 向右）第 5 组被上限拦截；预设 2×2/三列/两行/两列/单组树与 pane 数量正确；锁定组打开新文件落到其它组；标签移动后空组自动移除；快照含 layout/groups。

## 4. 边界 / 未做

- 不做 5 个以上编辑组；不做窗口级浮动编辑器窗口 / 任意网格跨行列合并（split 树支持嵌套行列，已覆盖单组、两列、三列、两行、2×2 及连续拆分）。
- 不再提供同组内 50/50 的 Markdown「并排」（`#ide-md-split` 已移除）；编辑源码 + 预览统一通过拆分编辑器跨组完成，跨组预览已支持随源码编辑实时刷新。
- Markdown 预览不再提供工具栏标题目录面板（`#ide-md-toc-btn` 已移除）；正文内 `#` 锚点跳转仍保留；聊天 `.md-toc` 与 PDF 阅读器目录不受影响。
- Markdown 标题栏图标按钮按 VS Code 语义：普通点击侧边打开预览、Alt+点击当前分组打开、预览态切回源码；未新增 `Ctrl+K V` 键位（保留 `Ctrl+Shift+V` 切换预览与命令面板「Markdown 预览到侧边」）。
- 未实现「拖标签到编辑区右/下边缘高亮并拆分新组」（当前跨组拖动移动已有，拆分入口为组头按钮/Alt+点击/组菜单/标签右键/命令）；未实现 VS Code 的 Split in Group（同一 tab 内拆成两份同文件视图）。
- 组头上下文工具条中 `#ide-md-ctx` / `#ide-browser-ctx` 仍是共享单份跟随活动组（审阅条与阅读器顶栏已按组实例）；非左组基础动作（运行/预览/审阅/保存）已克隆并跟随各自组。
- 组焦点数字快捷键（Ctrl+1..4）未新增；最大化/锁定状态已进快照但未提供独立设置项。
- 报告里 `d13.workspace_restore_tabs` 恢复结果为 left=7（含历史合并残留的重复标签），功能断言通过；旧快照与 `patch({split})` 兼容路径已覆盖。
