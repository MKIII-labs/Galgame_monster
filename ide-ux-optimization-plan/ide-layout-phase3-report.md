# IDE 布局与预览/阅读器体验 · Phase 3 收尾报告

- 生成日期：2026-12-23
- 依据：`ide-ux-optimization-plan/ide-layout-research-20261223.html`（§5 Phase 3 / §6 验收）
- 范围：Phase 3「打磨、清理与文档」——清理旧顶栏 DOM / CSS、响应式收拢、可访问性走查、截图矩阵与门禁更新。
- 约束：不碰 Phase 2 记录在案的边界（EditorItem 单例宿主、浏览器桥页面模型、PDF 合成标签），不更新 README（本轮未 push，按用户规则 push 前再全量更新）。

## 1. 结论

- 五种表面（file / md / browser / pdf / diff）保持 **2 层 / 81px**（`#app-topbar` 46px + `.ide-tabsbar` 35px），页签行 1、可见 `tablist` 1、header 无溢出；未知控制台错误 0。
- 浏览器工具条完成真正的 DOM 清理：删除 `#ide-preview` 内的 `.ide-preview-bar`，改为常驻 `.ide-tabsbar` 的 `#ide-browser-ctx`（仅 `data-surface="browser"` 显示）；旧 `.ide-preview-tabsbar` / `.ide-md-head` / `.ide-preview-bar` 的 DOM、CSS 与探针探测项全部移除。
- 新增 **编辑组容器查询** 响应式策略：按 `.ide-pane` 实际宽度（而非仅视口）在 ≤600 / ≤300 / ≤150px 三档收拢 header，1440 / 1024 / 720 / 520 / 390 五种宽度 × 五种表面全部无 header 溢出、无页面/主区横向溢出，header 高度恒为 35px 且始终单一 tablist。
- header 可访问性扫描（五表面 × 五宽度，共 25 格）：可见控件缺名称 **0**、命中区 <24×24 **0**；修正 PDF 页码输入 36×19 → 高 24px，并补齐列表/菜单语义与 Esc 焦点归还。
- 截图矩阵 30 张（5 表面 × 3 宽度 1440/1024/390 × 浅/深色）生成并抽查；走查中发现并修复深色 Markdown 预览右侧被 Monaco 小地图透出的旧 z-index 问题（`.ide-md` z-index 3 → 6）。

## 2. 本轮改动

### 2.1 清理旧顶栏（DOM / CSS / 探针）
- `web/index.html`：删除 `#ide-preview` 内的 `<div class="ide-preview-bar">`，把其子控件（后退 / 前进 / 刷新 / 地址栏 / 打开 / 页面下拉 / 选择元素 / 控制台 / ⋯ / 关闭）原样迁入左侧 `.ide-tabsbar` 的 `<div id="ide-browser-ctx" class="ide-ctx ide-browser-ctx hidden" data-ctx="browser">`；PDF / 审阅 / MD 上下文保持原有 `ideSyncSurface` 挂载。
- `web/ide-tabs.js`：`ideSyncSurface()` 改为把 `#ide-browser-ctx` 移到当前分组 tabsbar 并按 `s !== 'browser'` 切换 `hidden`；`.rd-bar` 的 `in-tabsbar` 运行时搬迁保留（独立阅读 / 全屏仍需它留在 `.rd-root`）。
- `web/css/ide.css`：删除 `.ide-preview-bar` 整套样式与 `.ide-preview-bar.in-tabsbar` 覆盖，替换为 `.ide-browser-ctx` 紧凑样式（输入框 90/48px、控件 24px 高）。
- `scripts/ide_layout_budget.mjs`：删除已不存在的 `.ide-preview-bar` / `.ide-preview-tabsbar` / `.ide-md-head` 探测条带与 `mdHeadExists` / `previewTabsbarExists` 字段，改为 `browserCtxInTabsbar` 与 `legacyDomExists`（任选旧 DOM 出现即失败）。

### 2.2 响应式（容器查询，按编辑组宽度）
- `web/css/ide.css`：`.ide-pane` 增加 `container-type: inline-size; container-name: ide-pane`，新增三档 `@container ide-pane` 规则：
  - **≤600px**：浏览器地址栏缩到 48px、隐藏「打开」文字按钮（地址栏回车仍提交）。
  - **≤300px**：浏览器隐藏后退/前进/选择元素/控制台、页面按钮缩为仅 `▾` 图标；隐藏 browser 表面下的 `#ide-preview-btn` 与保存按钮；Markdown 隐藏分段控件 / 目录 / 导出 / 未保存标记（保留 `⋯` 菜单与头部 Markdown 预览切换图标）；审阅隐藏 `‹ ›` 并压缩按钮间距与内边距。
  - **≤150px**：隐藏头部工具图标（保存 / 运行 / 预览 / 审阅 / MD / 折叠对话）与合成 PDF 标签，浏览器仅留 `▾` / `⋯` / `✕`，审阅仅留 `⋯` / `✕`（接受/拒绝保留快捷键 `Ctrl+Enter` / `Ctrl+Backspace`），PDF 仅留 `Aa` / `⋯`（页码范围/缩放回退到键盘、滚轮与内容区）。
- 实测 pane 宽度（默认布局）：1440→754px、1024→627px、720→432px、520→232px、390→102px；全部 25 格 header 溢出为 false、页面与主区横向溢出均为 false。

### 2.3 可访问性与交互语义
- 命中区：`.rd-bar.in-tabsbar` 页码/缩放/模式控件统一 ≥24px 高（页码输入 36×19 → 高 24px）；`.rd-trans` / `.rd-icon` / `.rd-btn` / `.ide-browser-ctx` 按钮均 24px 高。
- 名称：`#ide-preview-url` 增加 `aria-label="预览网址"`；PDF 页码输入增加 `aria-label="页码"`；关闭浏览器页签补充 `aria-label`。
- 语义：浏览器页面下拉 `role="menu"` + 内嵌 `role="tablist"` 改为 `role="dialog"` + 内部 `role="listbox"` / 行 `role="option"`（触发按钮 `aria-haspopup="dialog"`）；Markdown 导出 / 「⋯」菜单项补 `role="menuitem"`；合成 PDF 标签补 `role="tab"` / `aria-selected` / 可聚焦。
- 键盘：`[data-pop]` 弹层按 `Esc` 关闭后焦点归还触发按钮；减弱动效沿用 `shell.css` 全局与 `#ide-panel` 内部规则（含新增控件）。

### 2.4 视觉走查修复
- 深色主题下 Markdown 全宽预览右侧会出现白色竖条：根因 `.ide-md` 的 `z-index: 3` 低于 Monaco minimap 的 `z-index: 5`；改为 `z-index: 6`（仍低于浏览器预览 8），浅/深色截图中预览完整覆盖编辑区。

## 3. 验收数据

### 3.1 顶部 chrome 预算（1440×900，headless Edge）
| 表面 | 层数 | 高度 | 组合 | 页签行 | 可见 tablist |
|---|---|---|---|---|---|
| file | 2 | 81px | topbar 46 + tabsbar 35 | 1 | 1 |
| md | 2 | 81px | topbar 46 + tabsbar 35 | 1 | 1 |
| browser | 2 | 81px | topbar 46 + tabsbar 35 | 1 | 1 |
| pdf | 2 | 81px | topbar 46 + tabsbar 35 | 1 | 1 |
| diff | 2 | 81px | topbar 46 + tabsbar 35 | 1 | 1 |

其他断言：`legacy_dom_removed`、`browser_bar_in_tabsbar`、`pdf_bar_in_tabsbar`、`single_tablist`、`header_no_overflow`、Phase 1 附加项（crumbs 开关 24px、MD 并排 0.5/0.5、MD 上下文动作、浏览器页面下拉、审阅 ⋯ 菜单）与命令面板 4 场景（centerΔ=0px / fixed / z=10000）全部通过；布局探针 54/54 项通过。

### 3.2 响应式矩阵（`result.responsive`，全部 ok）
| 表面 | 1440 | 1024 | 720 | 520 | 390 |
|---|---|---|---|---|---|
| file | ok(35) | ok(35) | ok(35) | ok(35) | ok(35) |
| md | ok(35) | ok(35) | ok(35) | ok(35) | ok(35) |
| browser | ok(35) | ok(35) | ok(35) | ok(35) | ok(35) |
| pdf | ok(35) | ok(35) | ok(35) | ok(35) | ok(35) |
| diff | ok(35) | ok(35) | ok(35) | ok(35) | ok(35) |

每格检查：header 溢出、页面横向溢出、主区横向溢出、页签行 / 可见 tablist ≤1、header 可见控件名称与命中区（≥24×24）、header 高度与其它表面一致。

### 3.3 截图矩阵（`node scripts/ide_layout_budget.mjs --shots`）
- 输出：`data/eval/ide-ux/layout-shots/`（被 `.gitignore` 忽略，按需重新生成），共 30 张：
  - 表面：file / md / browser / pdf / diff
  - 宽度：1440×900、1024×768、390×844
  - 主题：light / dark
- 人工抽查：`browser-1440-light/dark`、`md-1440-light/dark`、`pdf-1440-light`、`diff-1440-light`、`browser-1024-light`、`browser-390-light/dark`、`pdf-390-light`、`file-390-light`。headless 环境中的 Monaco worker 缺失错误卡（已知噪声）在截图前隐藏，不计入产品界面。

## 4. 验证结果

- `node scripts/ide_layout_budget.mjs`（默认 phase2，含 Phase 3 响应式 / a11y）：**PASS**，54 项检查全过，25 个响应式格全 ok，未知控制台错误 0。
- `node scripts/ide_layout_budget.mjs --shots`：PASS，生成 30 张截图。
- `node scripts/check_ide_ux.mjs`：**65/65**（新增 Phase 3 清理 / 容器查询 / 24px 命中区 / 语义断言），本地基线已写入。
- `node scripts/check_ide_ci.mjs --require-parity`：**27/27**（LOC 14,142 / UX 65 / parity 107）。
- 隔离服务器 `scripts/ide_parity.mjs`：**107/107 通过，0 失败，1 跳过**（Electron 真实 WebContentsView 人工项）。
- 隔离 Electron `scripts/ide_desktop_check.mjs`：**PASS**（真实 WebContentsView 静态 / 本地反代渲染正常、未知错误 0、真实 data 未改动）。
- `node scripts/check_web_syntax.mjs`：148 个文件通过；`check_ui_tokens` 48 项通过；`hotkeys_test` 83/83 通过。
- 预算：IDE LOC 14,124 → **14,142**（Phase 3 响应式 / 语义调整，复杂度 / innerHTML / addEventListener / api / localStorage 计数保持原上限）；`scripts/ide_ci_baseline.json` 已同步 `totalLines: 14142`、`gates.uxChecks: 65` 与 note。

## 5. 未做 / 边界（如实记录）

1. **编辑器 item 模型的完整统一仍未做**：`#ide-preview` / `#ide-md` / `#ide-diff` / `#rd-root` 仍是单例节点在分组间移动；浏览器每页仍是 Electron 桥内的页面（未变成 `#ide-tabs` 的独立 tab）；PDF 仍使用合成的 `#rd-ide-tab`（保留在 tabsbar，`ui_smoke` 仍断言它在关闭后移除），因此 `.rd-ide-tab` 与 `.review-bar` 样式/结构仍在使用，未删除。
2. **窄屏动作收进 ⋯ 的程度**：≤300 / ≤150px 档位主要是隐藏低优先级动作并保留各表面既有 `⋯` 菜单与快捷键；Markdown 编辑/预览/并排的分段与浏览器前进/后退等在极窄宽度不可见（可通过快捷键 / 命令面板 / 放宽窗口恢复），不是完整的「全部动作动态移入 ⋯」实现。
3. **响应式媒体断点**：采用 `.ide-pane` 容器查询，依赖 Chromium/Edge 105+；Electron 与当前开发浏览器均满足。极窄 102px 编辑区是默认布局下侧栏 + 对话列挤压的结果，极端场景下头部仅保留一组核心按钮。
4. **README**：本轮未提交 / 未 push，按用户规则不在此时全量更新 README。

## 6. 复现命令

```powershell
node scripts/ide_layout_budget.mjs                 # 预算 + 响应式 + header a11y（默认 phase2）
node scripts/ide_layout_budget.mjs --shots         # 同时生成 30 张浅/深色 × 三宽度截图
node scripts/check_ide_ux.mjs                      # 65 项静态验收
node scripts/check_ide_budget.mjs                  # IDE LOC / 复杂度计数
node scripts/check_ide_ci.mjs --require-parity     # 收尾门禁（需最新 parity 报告）
```
