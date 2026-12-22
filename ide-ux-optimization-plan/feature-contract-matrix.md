# IDE 13 域 Feature Contract Matrix（P0 基线）

> 依据：[ide-ux-optimization-plan.html](./ide-ux-optimization-plan.html) §2.3 能力域、§3 无损边界、§5 交互细节、§7 验证与闸门。
> 状态：**P0 已冻结；P1 预览/导出宿主已重写；P2 统一 ReviewCenter / DiffViewer 已接通四入口；P3 工作台组件化（TreeView / 搜索替换 / TabStrip-Split / PanelHost / 工作区快照 v1 / 命令中心）已完成；P4 编辑器与 AI 协作完整化已完成；P5 工作区恢复 / 草稿备份 / 崩溃恢复与无障碍收尾已完成；**P6 收尾固化完成：CI 棘轮门禁（预算 / 复杂度 / 计数器 / UX 静态 / 快捷键）已接入，13 域 parity 93/93 通过，可访问性缺陷 0，兼容门面与旧键迁移审计保留；历史 M5 硬门（LOC ≤4,780 / 硬门 4,821、IDE-CI ≥400、SUS ≥85 且 n≥8 对照研究）经用户确认如实标注未达成 / 未执行，不伪造数据**（回滚点 = 提交回退）。旧实现清理仅在 P1–P3 删除旧预览/审阅/树/搜索/标签/面板代码时完成，本轮审计未发现可再删除的内部迁移垫片；契约要求的兼容门面（`ideInitOnce` / `ideOnTreeChanged` / `openIdeFile` / `ideShowView` / `window.ideBottom` 等）与旧 localStorage/config 只读迁移保留。后续维护任何重写/删除旧实现前，必须先通过本矩阵对应条目的 parity 回归；不允许以「少用」「可替代」为由静默删除或降低语义。

## 0. 使用方式与验证入口

- **契约优先级**：本矩阵 > 实现方式。可以替换实现、合并代码、调整布局，但不得删除入口、改变语义、削弱可访问性、改变编码/文件格式，或让既有操作多出不可接受步骤。
- **规则**（方案 §3）：
  1. Contract First：每条能力至少绑定一个自动化用例或人工清单。
  2. 外部契约不改：`/api/ide/*`、`/api/git/*`、`/api/debug/*`、事件 `sandbox_tree`、配置键 `lsp_enabled` 等；兼容门面 `ideInitOnce`、`ideOnTreeChanged`、`openIdeFile`、`ideShowView`、`window.ideBottom` 等保持转发。
  3. 性能预算只降不升：按键路径禁止同步 I/O / 强制同步布局 / 等待网络。
  4. 编辑与数据安全零容忍：未保存拦截、冲突三选一、自动保存、编码写回、替换 dry-run、AI 撤销、Git 破坏性确认。
  5. 无障碍与主题不降级；不接受「先合并，后续再补」。
  6. 代码量统计防作弊：范围见 `scripts/check_ide_budget.mjs`，禁止改名搬家或删功能达线。

### 自动化验证入口（P0 落地，P1 扩展）

| 脚本 | 作用 | 当前结果 | 产物 |
|---|---|---|---|
| `node scripts/ide_parity.mjs` | CDP headless 回放 13 域标准任务 + 预览宿主 / P2 审阅中心 / P3 工作台 / P4 专项 + P5（草稿自动备份与恢复、外部修改/缺失校验、另存副本/丢弃、崩溃恢复条与默认布局、审阅队列快照恢复、标签/面板键盘路径、无障碍阈值）+ Phase 1（任务探针、任务 4 桩模型夹具、任务 6 临时 Git 仓库夹具）+ 性能采样 + a11y 扫描 + 控制台错误 | **96 通过 / 0 失败 / 5 跳过**（P0：47/0/7；P1：61/0/6；P2：68/0/6；P3：78/0/6；P4：88/0/6；P6：93/0/6；Phase 1 第二批：95/0/6；**Phase 1 收尾：96/0/5**） | `data/eval/ide-ux/parity-report.json`、`ide-parity-report.md`、`task-metrics.json`、`parity-shots/`（data/ 本地） |
| `node scripts/check_ide_ux.mjs` | 命令注册表 / when 禁用原因 / 焦点归还 / ARIA / 反馈 / 审阅绑定 / P1 预览宿主 / P2 审阅中心 / P3 工作台 / P4 任务中心与 AI 草稿 / P5 恢复与无障碍 / P6 Phase 1（T1 探针、T2 指标+C 代理信号、T3 研究计分工具、T4 K 一致性矩阵、T5 S 故障注入矩阵、T6 R/E 口径诊断、T7 任务 4/6 夹具） | **53/53** | `data/eval/ide-ux/baseline.json`（data/ 本地） |
| `node scripts/ide_metrics.mjs` | IDE-CI 六维摩擦比与门槛汇总（基线快照仍为 P0，便于阶段对比；含 `r_analysis` / `e_analysis` 口径诊断与 `phase1_calibration` C/K/S 代理归档，未合入 F） | P0 基线 100；P6 F=0.7131 / IDE-CI=140.23；Phase 1 第二批 F=1.0084 / 99.17；**Phase 1 收尾 F=0.9363 / IDE-CI=106.81**（R 0.748；E 1.7464 受任务 3 pyright 实测 2045ms vs P0 fallback 264ms 环境差异影响，`e_analysis` 已标离群；C/K/S 仍按 1.00 占位，A 0；不作优化宣称；距目标 ≥400 仍有差距） | `data/eval/ide-ux/ide-metrics.json`、`ide-metrics-baseline.json` |
| `node scripts/check_ide_budget.mjs` | IDE 专属代码量 / 复杂度配额 | 当前 **13,979 行**（Phase 1 探针/埋点与任务夹具相关改动经 `GMIDE.dom.el` / 内联清理抵消后仍 ≤13,980 棘轮；历史 M5 目标 4,780 / 硬门 4,821 **未达成**） | `--json` 输出 |
| `node scripts/check_ide_ci.mjs` | **P6 收尾门禁**：IDE 预算 / 复杂度 / `innerHTML` / `addEventListener` / `api` / `localStorage` 棘轮 + Web 语法 + UI 令牌 + 快捷键 + UX 静态 + T2/T3/T4/T5 自测；`--require-parity` 再校验 13 域 parity 报告、关键专项、任务探针、K 一致性矩阵、S 故障注入矩阵 | **27/27 通过**（基线 `scripts/ide_ci_baseline.json`：LOC 13,980、顶层函数 198、>80 行 6、最长 116、innerHTML 95、addEventListener 102、api 101、localStorage 25；gates parity 96/0/5、UX 53、跳过上限 5、a11y 0 缺陷、K proxy 21/21、S 15/15）；如实输出 LOC/IDE-CI/SUS 未达标 | 终端 / `--json` |
| `node scripts/check_web_syntax.mjs` | Web JS 语法检查 | 通过 | 终端输出 |
| `node scripts/check_ui_tokens.mjs` | 浅/深/高对比 48 项对比度与令牌检查 | 通过 | 终端输出 |
| `cd ts; .\node_modules\.bin\tsc.exe --noEmit --noUnusedLocals --noUnusedParameters` | 后端严格类型检查 | 通过 | 终端输出 |
| `cd ts; ..\runtime\bun\bun.exe test tests/unit` | 后端单测 | 基线通过 | 终端输出 |
| `node scripts/hotkeys_test.js` | 快捷键纯逻辑单测 | 基线通过 | 终端输出 |

> P0 parity 的环境限制与跳过项是基线的一部分，不是「已通过」：见 §3 跳过清单与人工清单。每阶段完成前必须重跑上述全部命令并更新对应产物。

## 1. 13 域总览

| # | 能力域 | P0 优先级 | parity 自动化 | 主要人工 / Electron / 夹具待办 |
|---|---|---|---|---|
| 1 | 工作区与文件树 | P0 | `d01.tree_render` / `d01.tree_lazy_dir` / `d01.tree_keyboard_roving` | 多选、拖拽移动、剪贴板、重命名/删除、拖出、watcher 增量、Git 装饰 |
| 2 | 编辑器与布局 | P0 | `d02.open_tab_model` / `d02.crumbs_symbol` / `d02.edit_dirty` / `d02.save_persist` / `d02.split_toggle` / `d02.settings_options` / `d02.autosave_tab_restore` | GBK 写回、空白字符渲染、六主题、Monaco 回退、超 2MB 拦截 |
| 3 | 打开 / 保存 / 冲突 | P0 | `d03.quick_open` / `d03.conflict_three_way` / `d03.unsaved_close_guard` | 退出拦截（beforeunload）实机弹窗、外部轮询提示、保存失败重试路径 |
| 4 | 搜索与替换 | P0 | `d04.search_hits` / `d04.hit_jump` / `d04.replace_dry_run_cancel` | 全沙箱扫描性能、语义搜索、替换后未保存文件保护、撤销入口 |
| 5 | 编辑器增强 | P0 | `d05.lang_mode` / `d05.ai_gate` | 真实轻量模型补全端到端、Esc 取消、候选切换、颜色装饰 |
| 6 | 语言服务 | P0 | `d06.diagnostics` / `d06.problems_panel` | 定义/引用/实现/悬停/重命名应用、`lsp_enabled=false` 零请求 |
| 7 | 终端与底部面板 | P0 | `d07.terminal_start_io` / `d07.terminal_tabs_switch` / `d07.terminal_clear_interrupt_restart` / `d07.terminal_close` | 高度记忆/双击恢复、拖动条、问题/大纲/结果面板内部视图 |
| 8 | 运行与调试 | P0 | `d08.debug_panel`（入口/断点状态）；`d08.debug_session` 跳过 | Node/CDP 与 Python debugpy 实际 start/step/stop、变量/调用栈/求值 |
| 9 | 构建、检查、格式化 | P0 | `d09.tools_panel` / `d09.lint_api`；`d09.build_chain` 跳过 | gcc/clang 构建、LaTeX 编译/清理/PDF、Shift+Alt+F 写盘、异步不阻塞 |
| 10 | 预览、阅读与导出 | P0 | `d10.md_preview_render` / `d10.md_side_preview` / `d10.md_export_html` / `d10.browser_preview_fallback` + P1：`d10.browser_lifecycle` / `d10.browser_state_restore` / `d10.browser_error_actions` / `d10.browser_timeout` / `d10.browser_side_split` / `d10.browser_close_cleanup` / `d10.md_state_restore` / `d10.md_split_collapse_restore` / `d10.md_large_loading` / `d10.md_error_actions` / `d10.md_unsaved_consistency` / `d10.export_html_task` / `d10.export_pdf_task` / `d10.preview_commands_context` | 真实 Electron WebContentsView 渲染（模拟桥接已覆盖生命周期）、PDF/Word/PPT 转阅读器 |
| 11 | AI 协作与审阅 | P0 / P2 | P0：`d11.review_diff_open` / `d11.review_hunk_bar` / `d11.review_hunk_revert` / `d11.review_whole_undo` / `d11.review_keep_accept` / `d11.files_changed_card` + P2：`d11.review_center_nav_summary_anno` / `d11.review_batch_confirm_consistency` / `d11.review_batch_failure_rollback` / `d11.review_expired_path` / `d11.git_diff_readonly_center` / `d11.git_review_summary_center` / `d11.review_shortcuts_commands` | 内联改写/追问真实模型；Git 仓库专用交互夹具（暂存/提交） |
| 12 | Git 源代码管理 | P0 / P2 | `d12.git_panel_fallback`；P2：`d11.git_diff_readonly_center` / `d11.git_review_summary_center` 覆盖只读 diff / 提交 patch / AI 审查；`d12.git_interactive` 跳过（无仓库夹具） | 状态/暂存/提交/历史/分支/标签/同步/AI 提交信息/丢弃清理（需专用 git 夹具） |
| 13 | 命令、批注与外部集成 | P0 / P1 / P3 | `d13.palette_runtime` / `d13.palette_focus_restore` / `d13.annotations` / `d13.commands_registry` + P3：`d13.workspace_snapshot_migration` / `d13.workspace_restore_tabs` / `d13.command_center_single_source` | `#` 引用、VS Code 打开与只读导入、快捷键改键 UI、开发工具状态细节 |

## 2. 分域契约明细

> 「验证」列：`parity:<id>` = `scripts/ide_parity.mjs` 检查项；`ux:<名称>` = `scripts/check_ide_ux.mjs`；`manual` = Electron/人工清单（P0 报告见对应 SKIP 或后续阶段补齐）。

### D01 工作区与文件树

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D01-01 | 按目录懒加载 | 资源管理器 / `Ctrl+Shift+E`；树行点击/ArrowRight | 首屏只取根目录；展开目录才请求子项；空目录显示空态 | 读取失败显示「读取失败：原因」+ 重试按钮；空沙箱给「新建文件」；子项列表含根目录隐藏夹具也能被树展示 | `parity:d01.tree_render`、`parity:d01.tree_lazy_dir`、`parity:d01.tree_keyboard_menu_retry` |
| D01-02 | watcher 增量刷新 | `/api/events` 的 `sandbox_tree` → `ideOnTreeChanged` | 只刷新受影响且已加载目录；`rev` 回退/重复事件忽略；不重建整棵树导致展开态全丢 | 队列 80ms 去抖；非 IDE 模式忽略；切会话丢弃旧结果 | `parity:d01.tree_watcher_refresh` |
| D01-03 | 多选 / Shift 范围选择 | 树行点击、Ctrl/Shift 点击、键盘 Shift+↑↓ | 选择状态与当前打开文件解耦；多选删除列全路径；复制/剪切多路径 | 无选中时操作回退到当前打开文件；保留锚点 `ideSelAnchor` | `parity:d01.tree_keyboard_menu_retry`；`manual`（多选删除/复制） |
| D01-04 | 拖拽移动 / 拖出真实文件 | 树内拖动；拖到外部（`ideDropSource` / dragstart） | 目录移动后已打开标签 / 缓存 / 脏标记 / 断点路径全部重映射；失败不动文件 | 空文件列表拖出给真实文件路径；跨根目录禁止；移动失败 toast 原因 | `manual` |
| D01-05 | 右键菜单与剪贴板（复制/粘贴/复制路径/重命名/删除） | 树/标签右键；F2；Delete；`Ctrl+C/X/V` | 菜单支持 ↑↓ / Home / End / Esc；删除走统一确认框；删除/重命名刷新树且同步打开标签 | 同名冲突由后端报错；多选删除逐个校验；不静默覆盖已有文件；失败提示原因（`ideChoose` 带「重试」） | `ux:IDE 决策失败提示带「重试」下一步`；`manual` |
| D01-06 | 拖出真实文件 | 树/标签原生 drag | 拖出路径是沙箱内真实相对路径 | 仅支持单来源拖出，结束后清理拖拽源；空/不存在路径不拖出 | `manual` |
| D01-07 | Git 装饰 | 树行 Git 字母/颜色（`ideRefreshGitMarks`） | 非 Git 仓库不报错；状态来自 `/api/git/status`，与 Git 面板同源 | 状态拉取失败不阻塞树；仓库切换后重拉 | `manual`（无仓库环境跳过） |
| D01-08 | 键盘导航 | ↑↓←→ Home End Enter Space F2 Delete Escape 菜单键/Shift+F10 | roving tabindex 仅一个可见行 `tabIndex=0`；展开/收起/打开/上下文菜单全键盘可达；菜单 Esc 关闭后焦点归还原行；`role=tree/treeitem` | 输入法组合/内联输入框不抢事件；焦点行滚动可见 | `parity:d01.tree_keyboard_roving`、`parity:d01.tree_keyboard_menu_retry` |
| D01-09 | 目录展开记忆 / 工作区折叠 | `#ide-workspace` 折叠；目录展开状态入工作区快照 v1 | 记住用户展开目录；被删目录自动剔除；工作区根路径可折叠 | 根未设置时显示引导选择沙箱；切换会话按当前沙箱重建；损坏/缺失快照回退默认 | `parity:d13.workspace_snapshot_migration`；`manual`（外部改文件后展开态保持） |

### D02 编辑器与布局

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D02-01 | 内置 Monaco 离线可用（含回退） / 乐观打开 | 打开代码文件 → `#ide-editor` | 不联网加载 Monaco；Monaco 失败时回退 `#ide-text` textarea，仍可编辑/保存/置脏；点击即出加载标签与骨架（≤50ms），慢文件不阻塞其它标签，读取失败在编辑区保留重试 / 关闭占位；旧模型复用不重复读盘覆盖未保存内容 | 加载失败不阻塞 IDE 其余部分；过期打开结果不抢占新标签；切标签不重复读盘冲掉未保存修改 | `parity:d02.open_tab_model`、`parity:d02.edit_dirty`、`parity:d02.optimistic_open_nonblocking` |
| D02-02 | 多标签 / 未保存圆点 / 面包屑 | 点击树/快速打开；标签关闭/右键；`#ide-tabs` / `#ide-crumbs` | 标签标题、未保存圆点、面包屑路径一致；面包屑可显示符号层并打开符号选择 | 关闭当前激活右邻优先；隐藏/不存在的标签不残留；图片/PDF/文本走不同视图 | `parity:d02.open_tab_model`、`parity:d02.crumbs_symbol` |
| D02-03 | 切标签恢复光标 / 选区 / 滚动 / 折叠 | 标签点击、`Ctrl+Tab` / `Ctrl+Shift+Tab` / `Ctrl+PgUp/PgDn` | 每标签独立 `viewState`；切回恢复位置；关闭标签释放模型/缓存 | 2MB 截断文件禁止直接保存；图片标签禁止保存（提示）；跨分组同一文件复用模型不冲掉未保存改动 | `parity:d02.autosave_tab_restore` |
| D02-04 | 左右分屏 | `Ctrl+\`；`ideSplitToggle`；`#ide-split-close` | 右栏独立标签/光标/滚动；标签可跨分组拖拽；预览标签点击/双击固定；关闭右栏最后一个标签自动合回左栏；右栏 PDF 随合栏关闭；预览分屏合栏后状态回左栏 | 编辑器未加载时拒绝分屏给提示；窄屏（<860px）拒绝分屏且 resize 自动合并；分屏再打开文件走正确分组；侧边预览/浏览器预览不因合栏丢失状态 | `parity:d02.split_toggle`、`parity:d02.tabs_split_drag_narrow`、`parity:d10.md_side_preview`、`parity:d10.md_split_collapse_restore`、`parity:d10.browser_side_split` |
| D02-05 | 自动保存三档 | 设置 `#ide-autosave`：off / afterDelay / onFocusChange | 三档均保留现有语义；手动 `Ctrl+S` 始终有效；保存后清脏 | 2MB 截断不自动写回；保存冲突走三选一；定时器按文件清理 | `parity:d02.settings_options`；`manual`（延迟/失焦实际触发） |
| D02-06 | UTF-8 / GBK 识别与写回 | 打开/保存文本文件；状态栏编码 | 打开时保留原编码；保存按原编码写回；不改换行语义 | 编码探测失败回退 UTF-8；二进制不走文本编辑器；非 UTF-8 在全局替换中跳过并计数 | `parity:d02.open_tab_model`（utf-8）；`manual` GBK roundtrip（后续 P1/P3 自动化） |
| D02-07 | 空白字符五档 | 设置 `#ide-whitespace` | 五档（关闭 / 选区内 / 行尾 / 词之间 / 全部）选择保留并应用到 Monaco | 切换立即生效；不修改文件内容 | `parity:d02.settings_options`；`manual`（视觉渲染） |
| D02-08 | 六套主题跟随 | 设置 → 主题（浅色 / 深色 / 高对比暗 / 暗夜紫 / 深林绿 / 护眼纸白） | Monaco 主题与界面明暗跟随；图标集换色不重建树丢展开态 | 主题切换时编辑器、Diff 模型、终端主题同步；不丢文件状态 | `manual`（后续 P5 视觉与对比度回归） |
| D02-09 | 布局辅助 | 拖拽调宽侧栏/分屏/终端/聊天；双击恢复；Zen；折叠聊天 `Ctrl+Alt+J` | 宽度/高度/分屏比例统一写入工作区快照 v1（旧键无损迁移）；双击恢复默认；切模式保留布局；Zen 可退出；崩溃挂起后由用户选择恢复工作区 / 默认布局 | 窄屏自动收起资源管理器/合并分屏；布局持久化不阻塞首屏；快照损坏回退默认；恢复失败安全回退默认布局 | `parity:d13.workspace_snapshot_migration`、`parity:d13.workspace_restore_tabs`、`parity:p5.recovery_validation_copy_discard_crash`、`parity:p3.layout_panel_switch_perf` |
| D02-10 | 未保存草稿备份 / 崩溃恢复 | 自动备份；IDE 恢复条 `#ide-recovery`；`GMIDE.recovery` | 脏文件停顿约 0.7s 备份草稿（保存 / 关闭清理）；恢复前校验文件不存在 / 外部修改 / 与磁盘一致；恢复草稿只回编辑器不自动写盘；可另存 `.recovered` 副本或丢弃；审阅队列随快照恢复；页面隐藏 / 关闭时落盘并更新 `cleanExit`；恢复标签分屏实测 ~0.3s（目标 ≤1s，不含 I/O） | 崩溃提示先挂起自动恢复，避免覆盖现场；文件缺失恢复会重建；外部修改保留磁盘与草稿两边；恢复失败给重试；快照损坏回退默认并备份原数据 | `parity:p5.draft_backup_and_restore`、`parity:p5.recovery_validation_copy_discard_crash`、`parity:p5.review_snapshot_and_restore`、`parity:p5.keyboard_tab_panel_paths` |

### D03 打开 / 保存 / 冲突

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D03-01 | 快速打开 | `Ctrl+P` / 命令面板「快速打开文件」 | 文件索引缓存按会话+修订号复用；显示「最近打开」与「全部文件」分组；输入过滤打开 | 索引未就绪显示「正在读取文件列表…」后自动刷新；无匹配显示空态；Esc 关闭面板 | `parity:d03.quick_open`、`parity:d13.palette_runtime` |
| D03-02 | 保存当前 / 保存全部 | `Ctrl+S` 按钮 `#ide-save`；命令「保存全部文件」 | 保存写盘成功才清脏；保留编码；冲突时不静默覆盖 | 无打开文件「保存当前文件」禁用并给原因；保存全部无脏文件提示「没有未保存的改动」；保存失败 toast + 可再次保存 | `parity:d02.save_persist`；`ux:无打开文件时「保存当前文件」禁用并给出原因` |
| D03-03 | 外部修改监听 | 定时/保存前对比 `base_mtime`；外部变更提示/保留用户编辑 | 编辑器有未保存内容时不自动覆盖；发现磁盘变化给出提示 | 保存前 mtime 不一致返回冲突；重新载入不会覆盖正在编辑的其他文件 | `manual`（后续 P5 故障注入） |
| D03-04 | 保存冲突三选一 | 保存冲突弹层 `#ide-info`：重新载入 / 仍然覆盖 / 取消 | 取消：不改盘、保留编辑器内容；覆盖：以编辑器内容写盘并清脏；重新载入：丢弃本次编辑恢复磁盘内容 | 弹层按钮键盘可达；Esc 关闭等价取消；失败带错误原因 | `parity:d03.conflict_three_way` |
| D03-05 | 未保存关闭 / 批量关闭拦截 | 关闭标签/右键关闭其他/右侧/全部；关窗 `beforeunload` | 有脏文件先确认再关闭；取消后标签保留；多项脏只确认一次 | 切换文件/离开 IDE/退出前拦截；强制 reload 只针对目标文件清脏；取消不丢编辑 | `parity:d03.unsaved_close_guard`；`manual` 关窗弹窗 |

### D04 搜索与替换

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D04-01 | 沙箱内输入即搜 | 活动栏搜索 / `Ctrl+Shift+F` / 命令「在沙箱内搜索」；220ms 防抖；Enter 立即搜 | 旧请求按 `ideSearchSeq` 作废并中止旧 SSE；结果列表展示 `路径:行号`；点击跳转并定位行且保留搜索上下文 | 空查询清空；无匹配/搜索失败/取消显示明确文案（不抛到控制台）；隐藏目录不在文件索引范围内 | `parity:d04.search_hits`、`parity:d04.hit_jump`、`parity:d04.search_view_scope_progress_cancel` |
| D04-02 | 正则 / 语义 / 范围 / 进度取消 | 搜索面板范围（沙箱/当前文件）、`#ide-search-include`、`#ide-search-exclude`、`#ide-search-case`、`#ide-search-regex`、`#ide-search-semantic`、`#ide-search-cancel` | 沙箱搜索走 `/api/ide/search/stream`（SSE 进度/命中数/取消）；当前文件搜索直接读 Monaco model；include/exclude 支持空格分隔多个通配符；非法正则给错误；语义搜索走 `/api/codeindex/search` | 索引构建中不阻塞其他面板；请求失效丢弃旧结果；取消后不渲染旧结果；语义失败显示原因 | `parity:d04.search_view_scope_progress_cancel`、`parity:d04.search_hits` |
| D04-03 | 全局替换 dry-run + 单次可撤销事务 | `#ide-replace-all` → `#ide-info` 确认「全部替换」→ toast 撤销 / `#ide-replace-undo` | 先 dry-run 列影响文件/处数，取消不写盘；确认写盘返回一次 undo token 可整体撤销并刷新打开文件；当前文件替换走编辑器单步撤销 | 空输入提示先输入；无匹配提示；跳过非 UTF-8/超大文件计数；有未保存文件不覆盖其编辑并在预演中提示；截断上限提示再执行一次；撤销失败保留入口并提示原因 | `parity:d04.replace_dry_run_cancel`、`parity:d04.replace_transaction_undo` |
| D04-04 | 搜索/替换范围性能与进度（P3 已改造） | 同 D04-02；`/api/ide/search/stream` + `domain/ideSearch.ts`；`/api/ide/replace` 扩展 exclude/case/include | include/exclude 先过滤候选文件再逐个扫描；每 20 文件让出事件循环推送进度并检测取消；替换写盘失败整批回滚 | 大文件/二进制跳过并计数；密钥文件过滤与读取/替换一致；全量扫描期间界面可取消、不阻塞其它面板 | `parity:d04.search_view_scope_progress_cancel`、`parity:d04.replace_transaction_undo`；`ts/tests/unit/ide_search_replace.test.ts` |

### D05 编辑器增强

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D05-01 | 语言识别 / LaTeX 高亮 / 颜色装饰与取色 | 打开文件按扩展名设语言；`ideRegisterLatexLanguage`；颜色装饰 `ideRegisterColorProviders` | 未知扩展名回退 plaintext；LaTeX 自注册语言不污染其他语言；颜色装饰只读展示/取色不擅改文本 | 不支持的语法静默回退；Monaco 缺 API 时跳过装饰不崩 | `parity:d05.lang_mode`；`manual`（LaTeX 高亮/取色） |
| D05-02 | Monaco 标准编辑能力 | 撤销/重做/查找/替换/多光标/缩放等；改键与 HK_DEFS 编辑器域对应 | 默认不拦截 Monaco 原生键位；仅用户改键时才重绑对应动作；改键清单可恢复默认 | 编辑器聚焦时 `Ctrl+F` / `Ctrl+/` 让给 Monaco；不吞输入法/组合键 | `node scripts/hotkeys_test.js`；`manual` 改键回归 |
| D05-03 | AI Tab 补全 | 输入/手动触发 `Alt+\`；`Tab` 接受；`Esc` 关闭；`Alt+]` / `Alt+[` 切候选 | 仅轻量模型就绪且开关未关时发请求（`ideAiReady`）；无模型零请求并给「打开设置」入口与命令；延迟可配；只在行尾/安全位置触发；过期响应不展示；`Esc` / 取消立即中止在途请求并隐藏 ghost（≤16ms） | 取消/断网/超时静默返回空；内容或光标变化丢弃旧结果；不阻塞按键同步路径 | `parity:d05.ai_gate`、`parity:d05.ai_no_model_gate_settings`、`parity:d05.ai_cancel_abort`；`manual`（真实轻量模型接受/拒绝） |
| D05-04 | AI 内联改写 / 选中追问 | `Ctrl+I` / 命令「AI 改写选中代码」；`Ctrl+Alt+I` / 命令「AI 问问选中代码」 | 内联改写先展示草稿 / diff，点「应用替换」才写缓冲区；失败可重试、可取消、`Esc` 中止请求；应用后 `Ctrl+Z` 或 toast「撤销」可恢复；追问只开旁注卡片，不改缓冲区 / 选区 / 脏标记 | 选区变化/文件切换后拒绝应用并提示重试；网络失败保留草稿原因与重试；命令在未选中时禁用并说明原因 | `parity:d11.inline_draft_apply_undo`、`parity:d11.inline_error_retry_cancel`、`parity:d11.inline_ask_keeps_buffer` |

### D06 语言服务

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D06-01 | pyright 诊断 | 打开/保存 Python → `/api/ide/lsp/diagnostics`；问题面板 `Ctrl+Shift+M`；F8/Shift+F8 跳问题 | 诊断刷新按文件串行/去抖，旧结果不覆盖新状态；Marker 与问题列表一致 | LSP 未安装/不可用明确提示且不假装有结果；关闭 `lsp_enabled` 后零请求；诊断错误不影响编辑 | `parity:d06.diagnostics`、`parity:d06.problems_panel`；`manual` lsp_enabled=false |
| D06-02 | 大纲 | `Ctrl+Shift+O` / 命令「文件大纲」/ 底部面板 | 显示文件符号列表；点击跳转行；空文件/无符号有明确空态 | LSP 不可用回退 TeX outline 或空态提示；不抛异常 | `parity:d06.problems_panel`（入口）；`manual` 符号跳转 |
| D06-03 | 定义 / 引用 / 实现 | `F12` / `Shift+F12` / 命令 | 跳转前保留当前导航历史；返回原文件可后退；结果多条时给出选择 | 未找到显示提示不跳到错误位置；LSP 不可用给明确原因 | `manual`（后续 P3/P4 补自动化） |
| D06-04 | 悬停文档 | 编辑器/Monaco hover → `/api/ide/lsp/hover` | 异步获取、失败静默不打断输入 | 大请求超时不阻塞编辑器 | `manual` |
| D06-05 | 符号重命名 | `F2` / `/api/ide/lsp/rename` | 先 plan 再 apply；用户确认后写盘；返回修改文件清单 | 冲突/不可重命名返回原因；未 apply 不落盘；应用后可撤销（与写工具同源） | `manual`（P4 补自动 plan/apply 回归） |

### D07 终端与底部面板

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D07-01 | 内置多页签终端 | `Ctrl+\`` / 活动栏终端；`Ctrl+Shift+\`` 新建；`#ide-term-new` | ConPTY 会话真实 shell；多实例独立输出；关闭面板只隐藏进程，关闭页签才回收 | xterm 未加载/无会话/进程退出均有明确提示；进程退出后回车重启；切会话重置旧实例 | `parity:d07.terminal_start_io`、`parity:d07.terminal_tabs_switch` |
| D07-02 | 中断 / 清屏 / 重启 | `#ide-term-interrupt`、`#ide-term-clear`、`#ide-term-restart` | 中断只作用于当前实例；清屏清前端/后端缓冲不杀进程；重启后 cwd 保留并重新可用 | 重启失败保留旧状态并提示；不影响其它终端页签 | `parity:d07.terminal_clear_interrupt_restart` |
| D07-03 | 终端高度记忆 / 拖动恢复 | 拖动 `#ide-term-resizer`；双击恢复默认；工作区快照 `bottom.height`（旧键 `ide_term_height_v1` 迁移） | 高度持久化在合法范围；双击恢复默认 240px；面板隐藏时尺寸计算不异常 | 窗口缩放后 fit 正常；不出现 NaN 尺寸 | `parity:d07.panelhost_registry_max_restore`、`parity:d13.workspace_snapshot_migration` |
| D07-04 | 问题 / 大纲 / 结果面板统一底部面板 | `Ctrl+J`、页签 `data-btab=term/problems/outline/results`、`window.ideBottom`、PanelHost 注册表 | `window.ideBottom.sync/select/toggle/maxToggle/restore` 兼容门面保留；活动页签状态一致；双击标题栏最大化/还原并写入快照；页签方向键可达 | 无内容空态；面板可关闭；不同视图共用底部容器不互相覆盖；关闭后可按快照恢复 | `parity:d06.problems_panel`、`parity:d07.terminal_tabs_switch`、`parity:d07.panelhost_registry_max_restore` |
| D07-06 | 统一后台任务与状态栏 | 状态栏 `#ide-status-tasks`；构建 / 编译 / 导出 / 调试 / 翻译任务自动登记 | 任务条显示标签 / 进度文本，点击聚焦对应面板，运行中可取消（中止请求或结束调试 / 导出），失败保留原因与重试；任务存在时状态栏保持可见；调试 / 导出 / 翻译 / ruff 等接入同一中心 | 取消后不覆盖新状态；任务完成短暂显示后移除；失败任务可重试或关闭；无任务时不占位 | `parity:p4.tasks_status_cancel_retry`、`parity:p4.tasks_debug_export`；静态 `ux:统一后台任务模块已接入…` |
| D07-05 | 拖动调整面板 | resizer 拖动 | 拖动限制最小高度；双击恢复；不触发编辑区选中 | 释放后持久化；窗口太窄仍可操作 | `manual` |

### D08 运行与调试

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D08-01 | Node/CDP 调试与 Python(debugpy) | `F5` / `F10` / `F11` / `Shift+F11` / `Shift+F5`；侧栏「运行和调试」`Ctrl+Shift+D` | 断点按文件行保存（`/api/debug/breakpoints`）；调用栈/变量/求值/输出面板与调试状态同步 | 缺 debugpy/gdb/工具时明确提示、不自动安装；未启动调试时单步命令禁用并说明原因；停止清状态 | `parity:d08.debug_panel`、`ux:未启动调试时单步禁用并说明原因`；`parity:d08.debug_session` 跳过（人工） |
| D08-02 | 启动配置 | `#debug-program` / `#debug-args` / `#debug-stop-entry` | 默认当前文件；可指定脚本/参数/首行暂停；启动前保存未保存文件 | 不满足条件给提示；启动失败回填原因不残留假运行态 | `manual`（P0 基线） |

### D09 构建、检查、格式化

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D09-01 | 工具探测 | 侧栏「开发工具」`Ctrl+Shift+X` / `/api/ide/tools/status` | 展示 Python/ruff/gcc/g++/gdb/clangd/clang-format 可用性；缓存 30s 可强制刷新；不自动安装 | 检查失败显示「检查失败」；缺工具明确展示为空/不可用不影响其它功能 | `parity:d09.tools_panel` |
| D09-02 | ruff 检查 | 命令「Python：ruff 检查」/ 打开保存 Python | 结果回填问题面板/Marker；不修改文件 | 非 Python 禁用并给原因；ruff 缺失提示原因 | `parity:d09.lint_api` |
| D09-03 | C/C++ 检查与构建 | 命令「C：语法检查（gcc）」/ 构建 | gcc 诊断解析成问题列表；构建产物路径回填、可选运行 | 非 C 文件拒绝；工具缺失明确提示；构建失败输出可读 | `manual`（`d09.build_chain` 跳过，P0 仅入口/守卫） |
| D09-04 | LaTeX 编译 / 清理 / PDF 打开 | `Ctrl+Alt+B`；命令「打开当前 LaTeX 的 PDF」「清理 LaTeX 辅助文件」 | 编译前自动保存；错误回填问题面板；编译后可预览 PDF；清理只删辅助产物 | 非 `.tex` 禁用并说明原因；缺 latexmk/xelatex 明确提示；编译/清理异步不阻塞对话与终端 | `parity:d09.build_chain` 跳过（人工）；`ux:非 LaTeX 文件禁用编译并说明原因` |
| D09-05 | 格式化 | `Shift+Alt+F` / 命令「格式化文档」 | 按当前文件语言调用格式化器，保留文件编码；格式化可撤销 | 无格式化器/失败提示原因；不覆盖未保存改动（先保存或按接口返回） | `manual`（后续 P3/P4 补自动写盘-撤销校验） |

### D10 预览、阅读与导出

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D10-01 | Markdown 预览 | `Ctrl+Shift+V` / `#ide-md-btn` / 命令「Markdown 预览」 | 独立预览标签可切回源码；代码高亮 / Mermaid / 本地图 / 目录 / 锚点；编辑时防抖刷新；隐藏保留渲染状态与滚动位置；大文档先显示加载骨架；未保存显示 `● 未保存` 且预览直接使用编辑器当前内容（不写回源文件） | 非 Markdown 禁用并说明原因；空文件/缺图/渲染失败显示错误卡（重试 / 未保存提示）；切别的文件收起旧预览不丢状态 | `parity:d10.md_preview_render`、`parity:d10.md_state_restore`、`parity:d10.md_large_loading`、`parity:d10.md_unsaved_consistency`；`ux:Markdown 文件启用 Markdown 预览` |
| D10-02 | 在侧边预览 | 预览栏「在侧边预览」/ 命令 | 自动分屏并在另一分组打开预览标签；关闭右栏合回左栏且预览状态/滚动恢复；源文件不丢 | 非 Markdown 提示；分屏不可用时提示；预览关闭不关闭源标签 | `parity:d10.md_side_preview`、`parity:d10.md_split_collapse_restore` |
| D10-03 | 导出单文件 HTML | 预览栏「导出 HTML」/ 命令「导出当前 Markdown 为 HTML」 | 基于同一 Markdown 渲染函数与已渲染 DOM 内联 KaTeX/highlight CSS；沙箱图片转 data URL；任务条显示进度与成功位置（可打开/定位）；覆盖已有 `.html` 前确认 | 空文件提示；写入失败显示原因、日志与重试；取消覆盖不写盘；不修改源文件 | `parity:d10.md_export_html`、`parity:d10.export_html_task` |
| D10-04 | 导出 PDF | 预览栏「导出 PDF」/ 命令 | 通过 `/api/ide/export_pdf` 生成到沙箱；任务条显示进度/成功路径与大小/失败重试；覆盖已有 `.pdf` 前确认 | 后端失败/超时给原因，可重试、可展开日志；空文件提示；取消覆盖不写盘 | `parity:d10.export_pdf_task`（真实 Edge 生成产物） |
| D10-05 | 内置浏览器 WebContentsView 预览 | HTML 预览按钮 / `Ctrl+Alt+V` / 预览地址栏 / 静态与 dev server 反代 / computer_open | 统一宿主状态机：加载骨架/进度、原生视图就绪后显示、首帧超时提示；按会话隔离；不同文件各自保留浏览器标签，切文件收起不销毁、回来恢复原标签不重载；日志保留；关闭标签/会话重置清理 WebContentsView 与静态服务；地址栏/前进后退/刷新/视口/选元素/console 发送保持 | 非 Electron 环境明确降级；加载失败/超时/404 显示错误卡（重试 / 用默认应用打开 / 查看日志）；HTML 预览前保存失败/取消冲突则中止不展示旧页面；无页签/快速切换不卡旧页 | `parity:d10.browser_preview_fallback`、`parity:d10.browser_lifecycle`、`parity:d10.browser_state_restore`、`parity:d10.browser_error_actions`、`parity:d10.browser_timeout`、`parity:d10.browser_side_split`、`parity:d10.browser_close_cleanup`；`parity:d10.browser_preview_electron` 仅真实 Electron 渲染跳过（模拟桥接已覆盖逻辑） |
| D10-06 | PDF / Word / PPT 转交阅读器 | 打开文件 / PDF 临时标签；`Reader.open` | PDF 默认可停靠 IDE 编辑区并有临时标签；⤢ 全屏；关闭/切代码标签还原布局；Word/PPT 段落流 | 阅读器脚本懒加载失败提示刷新；切代码标签收起；不损失编辑器标签状态 | `manual`（阅读器主链路不在本矩阵 8 任务内；LaTeX PDF 走同一浏览器静态预览宿主） |
| D10-07 | 统一预览宿主与命令入口 | `GMIDE.preview`（`web/ide-preview.js`）；命令「重新加载当前预览」「关闭当前预览」；工具栏按钮只对适用文件出现 | 浏览器 / Markdown 共用状态卡、提示卡、导出任务条与动作事件模型；错误/导出动作可键盘聚焦；面板状态、日志、未保存标记与文件切换一致；会话切换/销毁清理监听与视图；快捷键 `Ctrl+Alt+V`（HTML 预览）与 `Ctrl+Shift+V`（Markdown 预览）同源 | 无预览打开/无可用重载时命令禁用并给原因；上下文按钮只对 HTML / Markdown 出现；覆盖确认取消安全；重复/快速切换以请求序号丢弃过期结果 | `parity:d10.preview_commands_context`、`ux:统一预览宿主脚本已接入且在 ide-core 之前加载`、`ux:预览错误三动作与导出任务动作已实现`、`ux:预览 / 导出命令与禁用原因、HTML 预览快捷键已注册` |

### D11 AI 协作与审阅

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D11-01 | 内联改写 / 选中追问 | `Ctrl+I` / `Ctrl+Alt+I` / 命令 | 针对当前文件/选区；无文件时禁用并给原因；AI 写入可撤销 | 无模型/网络失败给提示与重试路径；不修改未选中区域；不阻塞输入 | `ux:未打开文件时…`；`parity:d13.commands_registry`（命令与守卫）；`manual` 真实模型 |
| D11-02 | AI 变更审阅 diff | 聊天改动卡 / 标签 `#ide-diff-btn` / `reviewOpenFor` | P2 统一到单一 `#review-center`（IDE 与 Solo 弹窗共用同一 DOM / Monaco DiffViewer；旧 `#ide-git-diff` / `#ide-git-review` / 重复弹窗已删除）；显示文件/序号/增删行；快捷键 `Ctrl+Enter` 接受、`Ctrl+Backspace` 拒绝、Esc 关闭弹窗 | 快照过期显示占位与「重试 / 查看文件 / 保留并移出」；读取失败显示重试 / 查看文件 / 关闭；其它会话文件路径提示切回会话 | `parity:d11.review_diff_open`、`parity:d11.files_changed_card`、`parity:d11.review_center_nav_summary_anno` |
| D11-03 | 逐段审阅（hunk） | `#ide-hunk-bar`：接受 / 拒绝 / 点段名定位；`F7` / `Shift+F7` 上一处 / 下一处 | 逐段拒绝后端用同一 old 快照 + context 重算；文件被外部改动时 sha 校验拒绝并给原因；接受标记不影响其它段；Git 只读 diff 的段只可导航 | 拒绝后段索引变化清空标记；剩余增删为 0 自动移出队列；失败显示重试 / 查看文件 / 关闭且不丢已成功段 | `parity:d11.review_hunk_bar`、`parity:d11.review_hunk_revert`、`parity:d11.review_center_nav_summary_anno`、`parity:d11.review_shortcuts_commands` |
| D11-04 | 整次保留 / 撤销 | `#ide-review-keep` / `#ide-review-undo` / 弹窗 `#review-keep/#review-undo` | 保留调用 `/api/agent/accept` 丢弃快照并保留磁盘改动；撤销调用 `/api/agent/undo` 恢复替换/写入前内容并清空队列；同步文件改动卡状态 | 忙碌保护防连点；失败保留队列并提示；撤销后重载已打开文件保持内容与脏标记一致；按钮必须在面板挂载后真正可用 | `parity:d11.review_whole_undo`、`parity:d11.review_keep_accept`；`ux:审阅面板按钮在模板挂载后补绑` |
| D11-05 | AI 审阅摘要 | `#ide-review-ai-btn` / 摘要头部折叠按钮 → `/api/ide/review` | 只审当前会话可审条目；跳过其它会话计入 skipped；展示摘要/风险/流程；可折叠 / 展开（`Ctrl+Alt+S`）；Git 范围 AI 审查（`ideGitReview`）复用同一摘要组件、加载 / 失败重试 / 成功状态 | 无条目提示无可审查改动；请求中禁用按钮；失败在面板内显示错误 + 重试；关闭面板清摘要避免过期结论；摘要模式隐藏写操作按钮 | `parity:d11.review_center_nav_summary_anno`、`parity:d11.git_review_summary_center` |
| D11-06 | 文件改动声明条与提示栏 | 聊天回复末尾 `.files-changed`；输入框上方审阅提示栏 | 支持展开/收起（Enter 可操作）；显示状态（已保留/已撤销/已处理）与 +N −M；历史消息可用落库 tools 重建；点击文件跳 IDE；全部拒绝先确认；批量请求失败时队列与文件保持不变并显示重试 | 归属别的会话提示切回；已处理按钮禁用；条目撤销/清空后卡片自动移除；多文件批量撤销/接纳后端先整批预检，任一快照过期整批不改 | `parity:d11.files_changed_card`、`parity:d11.review_batch_confirm_consistency`、`parity:d11.review_batch_failure_rollback`、`parity:d11.review_expired_path` |
| D11-07 | 统一审阅中心（ReviewCenter / DiffViewer） | `GMIDE.review` / `#review-center`；AI 改动、逐段审阅、Git 只读 diff、Git 范围 AI 审查四入口 | 单一 DOM + 单一只读 Monaco 查看器 + 统一状态机；接受 / 拒绝 / 全部接受 / 全部拒绝（确认）/ 撤销事务；撤销后未脏的已打开文件自动重载、标签脏标记与队列一致、未保存编辑保留并提示；当前文件批注锚点列出并跳转；全部快捷键入 HK_DEFS 且命令面板同源带禁用原因 | 只读/摘要模式隐藏写操作按钮；空 / 加载 / 失败 / 过期状态完整；切换条目与滚动上下文重置；关闭或会话切换清理模型与监听 | `parity:d11.review_center_nav_summary_anno`、`parity:d11.review_batch_confirm_consistency`、`parity:d11.review_shortcuts_commands`、`ux:统一审阅中心单容器接入 IDE 与 Solo 弹窗` 等 |

### D12 Git 源代码管理

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D12-01 | 状态列表与 Git 装饰 | 活动栏 Git `Ctrl+Shift+G`；`/api/git/status` | 变更列表按已暂存/更改分组，未跟踪单独；与文件树装饰同源；刷新不丢当前页签 | 非 Git 仓库显示原因与 `git init` 提示，远端按钮禁用；状态读取失败显示原因 | `parity:d12.git_panel_fallback` |
| D12-02 | 暂存 / 取消暂存 / 提交 / amend | 行内 ＋/－、全选、暂存选中等；`#ide-git-commit-btn` | 提交只包含已暂存内容；空提交信息拦截；成功后刷新状态/历史/树装饰；不改写用户提交历史除非显式 amend | 无变更/失败给原因；危险操作（丢弃/删除/清理）先确认；不自动 push | `parity:d12.git_interactive` 跳过（需要专用 git 夹具；不能改用户资料库） |
| D12-03 | 历史 / 操作记录 / 分支 / 标签 / 同步 | 面板页签 changes/history/ops；分支菜单；fetch/pull/push | 历史分页/分支图开关；操作记录来自 `/api/git/ops`；分支/标签增删检出走接口；无远程时同步按钮禁用并说明 | 分支冲突/切换失败提示原因；pull 需确认；不覆盖未提交改动（由后端/前端确认） | `manual` / 专用 git 夹具待办 |
| D12-04 | AI 提交信息 / AI 范围审查 | `#ide-git-ai-msg`、`#ide-git-review-btn` → `/api/ide/review` | Git 范围 AI 审查落入统一审阅中心摘要模式；加载 / 失败重试 / 成功摘要可折叠；只读不写盘；结果不再写入独立 `#ide-git-review` 旧视图 | 无仓库/无改动/模型失败给明确提示并可重试；审查只读不写盘；关闭恢复编辑器 | `parity:d11.git_review_summary_center`；Git 提交链路 `manual`（无仓库夹具） |
| D12-05 | 只读 diff / 提交 patch | 点击 Git 变更行 `gitOpenDiff` / 提交 `gitOpenPatch` | 复用统一审阅中心与 DiffViewer，标记只读、隐藏接受 / 拒绝 / 全部按钮，保留文件 / 增删行与 hunk 导航；不改文件；Esc / 关闭返回编辑器 | 无快照/文件已删/二进制给原因；提交 patch 走同一 `makePatchDoc` 渲染 | `parity:d11.git_diff_readonly_center` |
| D12-06 | 丢弃 / 删除 / 清理未跟踪 | 行内按钮 / 批量操作 | 全部破坏性操作必须确认（含未跟踪清理不可恢复）；确认后才调用接口 | 取消无副作用；部分失败报告结果不静默成功 | `manual` |

### D13 命令、批注与外部集成

| ID | 能力（不可降级） | 入口 / 快捷键 | 无损不变量 | 边界 / 异常语义 | 验证 |
|---|---|---|---|---|---|
| D13-01 | 命令面板 / 命令中心与 MRU / 分组 | `Ctrl+Shift+P` / `F1`；输入 `>` 命令、无前缀文件、`@` 符号、`:` 行号；工具栏按钮（`data-hk`）、文件树右键菜单、IDE 快捷键同源 | 全部核心命令保留（含预览/导出、标签关闭、搜索替换撤销、命令面板/新建终端、配置轻量模型、终端/构建/AI 选中守卫等）；快捷键显示与 `HK_DEFS` 同源且改键后工具栏键位提示同步；空查询显示「最近使用 + 全部命令」/「最近打开 + 全部文件」；MRU（`gm.ide.cmdMru`）由命令中心统一读写；禁用项显示原因且不可执行；Esc 关闭并归还焦点到原控件；行高 ≥24px；ARIA combobox/listbox/live count | 禁用命令点击只提示不关闭面板/不执行；右键菜单项带 `cmd` 时从注册表取禁用原因并记 MRU；快捷键先查 `runByHk` 再回退旧分发；无匹配空态；命令执行后再打开面板焦点不被抢；文件索引未就绪自动刷新；预览/导出/运行/终端/选区/轻量模型配置禁用原因明确 | `parity:d13.palette_runtime`、`parity:d13.palette_focus_restore`、`parity:d13.command_center_single_source`、`parity:d13.command_key_hints_and_reasons`、`parity:d10.preview_commands_context`、`ux:*` 多项 |
| D13-02 | 快捷键注册表 | `?` 快捷键清单；设置逐项改键；分组 IDE/编辑器/输入框/全局 | 同组撞键拒绝、跨组允许并提示；用户自定义优先；`HK_DEFS` 是展示与判定唯一来源；快捷键单测保持通过；`ed.htmlPreview`（`Ctrl+Alt+V`）与命令面板同源 | 输入法组合中不触发；改键后 Monaco 动作解绑/重绑一致；不可改键项 fixed；`hk-doc.js` 必须同步登记新规则 | `node scripts/hotkeys_test.js`；`ux:快捷键展示与 HK_DEFS 同源`、`ux:预览 / 导出命令与禁用原因、HTML 预览快捷键已注册`；`manual` 改键 UI |
| D13-03 | 批注 | 活动栏批注；`Ctrl+Alt+M` / 命令「添加批注（选中行）」 | 行区间锚定 + quote 兜底；面板按当前文件加载/删除/跳转；共用 `/api/anno/*`；保存失败提示 | 无打开文件/无选区提示；删除确认；切换文件加载旧结果丢弃（`ideAnnoFile` 校验）；不污染其它文件 | `parity:d13.annotations` |
| D13-04 | `#` 引用 | 聊天输入框 `#` 菜单：当前文件 / 选区 / 诊断 / Git diff | 插入引用对象与后端上下文解析保持既有语义；图片/PDF 不提供文本引用 | 无 IDE 文件时隐藏/提示；引用路径不存在时给出可读错误；不把未保存内容错误冒充实盘内容 | `manual`（P0 跳过：`d13.reference_and_vscode`） |
| D13-05 | 开发工具状态 | 活动栏/命令「开发工具状态」、「显示开发工具」 | 展示本机工具可用性；刷新可强制；30s 缓存；失败可重试 | 不自动安装任何工具；缺工具显示提示 | `parity:d09.tools_panel` |
| D13-06 | VS Code 打开与只读导入 | 活动栏 VS Code 按钮 / 命令「在 VS Code 中打开当前沙箱」「从 VS Code 导入设置与扩展清单」 | 在 VS Code 打开同一沙箱目录；导入只读（仅读取本机 VS Code 设置/扩展清单并展示/应用可配项） | 未检测到 VS Code 给出提示；导入失败不修改已有配置；不提供第三方扩展宿主 | `manual`（`d13.reference_and_vscode` 跳过，外部程序） |
| D13-07 | 工作区快照 v1（P5 完善） | 自动保存 / 恢复；`gm.ide.workspace`；`GMIDE.recovery` | 版本化存储侧栏折叠/宽度/视图、工作区折叠、展开目录、底部面板开关/页签/高度/最大化、分屏比例与左右标签、最近文件、预览状态、导航与关闭栈、**未保存草稿、审阅队列、cleanExit 运行时状态** | 旧 localStorage 键与旧 config 首次无损迁移（旧键保留）；损坏 JSON 回退默认并备份 `gm.ide.workspace.bak`；恢复失败回退默认布局；草稿超限截断 / 最多 8 个 | `parity:d13.workspace_snapshot_migration`、`parity:d13.workspace_restore_tabs`、`parity:p5.draft_backup_and_restore`、`parity:p5.review_snapshot_and_restore` |

## 3. P0 跳过项与人工清单

以下项在 P0 parity 中明确记录为 **SKIP**（不是通过），原因与后续补齐方式：

| 跳过 ID | 内容 | 原因 | 后续补齐 |
|---|---|---|---|
| `d12.git_interactive` | Git 暂存→diff→AI 提交信息→提交 | 当前沙箱不是 Git 仓库；不能在用户资料库 `git init` | 建临时 git 夹具会话/目录，纳入 P2/P3 |
| `d10.browser_preview_electron` | 真实 Electron WebContentsView 渲染（静态/反代/外部网页） | 仅 Electron 主进程提供；P1 已用模拟桥接覆盖生命周期/错误/重试/清理，并扩展主进程错误/404 日志/关闭全部接口 | 后续用 Electron 自动化和人工清单复核真实渲染 |
| `d08.debug_session` | Node/Python 调试会话 start/step/stop | 会启动外部调试进程依赖本机工具 | P4 用受控小脚本 + 临时目录回归 |
| `d09.build_chain` | gcc/clang 构建、LaTeX、格式化写盘 | 外部工具链差异、写盘/起进程 | P4 在固定工具链环境补自动/人工清单 |
| `d08.commands_guard` | 调试命令 when 守卫 | 已由 `check_ide_ux.mjs` 覆盖 | 保持静态检查 |
| `d13.reference_and_vscode` | `#` 引用与 VS Code 打开/导入 | 外部程序与聊天输入框上下文 | P3/P4 定向回放 + 人工清单 |

人工清单最低要求（每个阶段重跑）：
1. 退出应用/刷新页面时未保存拦截弹窗（Electron 实机）。
2. 外部程序修改当前文件 → 编辑器提示保留 / 重新载入 / 覆盖路径。
3. 改键 UI：同组撞键拒绝、跨组提示、改键后命令面板与 `?` 清单同步。
4. `#` 引用当前文件 / 选区 / 诊断 / Git diff 插入内容正确。
5. VS Code 打开同一沙箱与只读导入清单正确。
6. Git 夹具：暂存/提交/丢弃/清理/分支切换/AI 提交信息/AI 审查。
7. Electron 内置浏览器预览：HTML 自动保存、切文件收起、静态/反代/外部网页、console 错误发送。
8. 调试会话：断点、单步、变量、调用栈、停止；Python 缺 debugpy 提示。

## 4. 跨域不变量（每个阶段都必须回归）

1. **数据安全**：未保存拦截、冲突三选一、编码写回、替换 dry-run、AI 撤销、Git 破坏性确认的语义不变；新增快照必须有版本号与损坏回退。
2. **异步竞态**：打开文件序号（旧响应不覆盖新打开）、搜索序号（旧结果丢弃）、命令面板关闭后焦点归还、审阅 busy 防连点、终端关闭回收。
3. **入口与可达性**：每个 P0 动作有命令面板入口与键盘路径（禁用时给原因）；快捷键与 `HK_DEFS` 同源；命中区 ≥24×24（当前基线见 a11y 扫描：7 个待修小命中区）。
4. **外部契约**：API 路径/请求字段/事件名/配置键/兼容门面不改；`GMIDE` 命名空间为准，旧全局入口由门面转发。
5. **错误与下一步**：失败提示必须说明原因并给出可执行下一步（重试/取消/设置/查看日志），不静默失败。
6. **性能**：按键路径禁止同步 I/O/强制布局/等待网络；关键路径 p95 相对 P0 基线只降不升。

## 5. 基线指标摘要（P0 冻结 → P1 更新）

- **Parity**：P0 47/47（7 跳过）→ P1 61/61（6 跳过）→ P2 68/68（6 跳过）→ P3 78/78（6 跳过）→ P4 88/88（6 跳过）→ P6 93/93（6 跳过）→ Phase 1 第二批 95/95（6 跳过）→ **Phase 1 收尾 96/96 通过，0 失败，5 跳过**；13 域均有通过项；未知控制台 / 运行时错误 = 0（已知 Monaco 基线噪声 `monaco_worker_not_found`、`monaco_canceled` 不计失败）；剩余 5 个跳过项为环境/人工清单（Electron 内置浏览器/PDF、调试会话、构建链、`d08.commands_guard`、`#` 引用/VS Code），不是「已通过」。Phase 1 新增：`p6.task_probe_prototype`（任务 1/2/5/8 探针完整、总事件 146）、`d05.ai_complete_task4`（桩模型任务 4，请求=1 建议=1 取消=true）、`d12.git_interactive`（任务 6 临时 Git 仓库：仓库=true 改动=true 暂存=true diff=true AI信息=true 提交后干净=true 提交记录=true）。
- **性能（headless CDP；Phase 1 提升为 n=30，非 Electron 实机）**：P0 基线 `key_to_frame_ms` p95 34.0ms、`open_skeleton_ms` 3.8ms、`open_editable_ms` 42.8ms、`tab_switch_ms` 35.6ms、`palette_open_ms` 24.3ms、`palette_filter_ms` 17.6ms、`preview_first_frame_ms` 5.8ms；P4/P5 采样仍满足绝对门槛；P3 面板切换 p95 侧栏 17.7ms / 底部面板 18.2ms；P5 工作区恢复标签/分屏 fixture 实测 ~0.3s（目标 ≤1s，不含 I/O）。Phase 1 收尾实测（n=30）：key 34.3/50、skeleton 2.3/50、editable 25.3/200、tab 28.5/80、palette 15.8/80ms。
- **a11y 静态扫描**：可见控件 27–28；**缺名称 0；小命中区 0**；高对比 / 减弱动效规则与 48 项对比度令牌检查通过。
- **代码量（硬门未达成）**：P0 10,079 → P1 11,256 → P2 11,410 → P3 12,710 → P4 13,485 → P6 13,980 → **Phase 1 13,979 行**（M5 目标 4,780 / 硬门 4,821 **未达成**；历史各阶段顺延门均未兑现，按用户确认「功能完整优先」保留功能，CI 以 `scripts/ide_ci_baseline.json` 13,980 为棘轮、只降不升，不修改目标数字）。
- **IDE-CI（目标未达成）**：P0 基线 F=1.00 / IDE-CI=100；P2 114.32；P3 116.44；P4 111.37；P6 F=0.7131 / IDE-CI=140.23；**Phase 1 收尾 F=0.9363 / IDE-CI=106.81**（R 0.748；E 1.7464 受本次任务 3 pyright 实测 2045ms vs P0 fallback 264ms 环境/范围变化影响，`e_analysis` 已标离群；A 维度因 a11y 缺陷 0 命中记为 f=0；C/K/S 仍按 1.00 占位）；目标 F≤0.25 / IDE-CI≥400 **未达成**，不作达标宣称。
- **Phase 1 收尾进度（2026-12-22）**：T1 任务探针、T2 任务指标（含 C 代理信号 `c_signals`）、T3 用户研究计分工具（`scripts/ux_study_score.mjs`，未伪造数据）、T4 K 一致性矩阵 21/21、T5 S 故障注入矩阵 15/15 + 防丢失守卫、T6 R/E 口径诊断（`r_analysis` / `e_analysis`，未改 F）、T7 任务 4 桩模型 + **任务 6 临时 Git 仓库夹具**（跳过项 6→5）、T8 门禁 27/27 + `phase1_calibration` 归档已完成；**仍需人工**：Electron 实机 n≥30、n≥4 预测试/n≥8 用户研究、路线 A/B 与 R v1.1 签字。详见 `phase1-report.md`。
- **主观测评（未执行）**：SUS ≥85 / UEQ / NASA-TLX + n≥8 受试者 8 任务计时未执行；`ux_study_score.mjs` 已提供输入模板与计分（`data/eval/ide-ux/ux-study.json`，不存在时门禁只报告未执行），仍需人工组织真实用户研究。**严禁伪造问卷分数或受试者数据。**

## 6. 后续阶段回滚开关约定

> P0 不引入未使用的产品开关；自 P1 起每个可替换块必须有独立回滚开关，并在进入下一阶段前验证「关闭开关 = 旧路径可用」。

| 阶段 | 可替换块（独立开关粒度） | 开关 / 回滚点 | 说明 |
|---|---|---|---|
| P1（已完成） | 预览宿主（Markdown / HTML / 网页）、导出链路 | **回滚点 = revert P1 提交**（按方案一已删除旧实现，不保留双路径代码） | parity 61/61 通过后替换；如需回退整体恢复提交前版本；后续专项改动继续独立提交 |
| P2（已完成） | ReviewCenter / DiffViewer、审阅事务 | **回滚点 = revert P2 提交**（旧审阅 / Git diff 实现已删除，不保留双路径） | parity 68/68 通过后替换；≤8,300 行代码量门经确认并入 P3 工作台收口兑现 |
| P3（已完成） | TreeView、SearchView、TabStrip/Split、PanelHost、工作区快照 v1、命令中心 | **回滚点 = revert P3 提交**（旧树/搜索/标签/面板实现已删除，不保留双路径） | parity 78/78 通过后替换；快照读取损坏回退默认并备份原始内容、旧键只读保留；**≤6,700 / ≤8,300 行预算门经用户确认顺延到 P4** |
| P4（已完成） | 乐观打开与失败重试、AI 补全取消 / 无模型门禁、内联改写草稿 diff 与撤销、统一后台任务、命令中心键位与禁用原因 | **回滚点 = revert P4 提交**（旧直接改写 / 无任务中心路径已替换，不保留双路径） | parity 88/88 通过后替换；**≤5,200 / ≤6,700 / ≤8,300 行预算门经用户确认继续顺延到 P5/P6** |
| P5（已完成） | 草稿备份 / 崩溃恢复 / 审阅队列快照、无障碍与视觉收尾 | **回滚点 = revert P5 提交**（恢复条 / 草稿备份 / 无障碍样式与旧实现替换，不保留双路径） | parity 93/93 通过后替换；恢复失败安全回退默认布局；**≤5,200 / ≤6,700 / ≤8,300 行预算门经用户确认继续顺延到 P6** |
| P6（已完成·收尾固化） | CI 棘轮门禁、文档/核对/发布预案；无新功能开关 | **回滚点 = revert P6 提交**（门禁脚本 / CI 步骤 / 文档；IDE 产品代码本轮未改，回退保留上一通过阶段标签） | parity 93/93 通过后固化；审计未发现可删内部迁移垫片，仅保留契约兼容门面与旧键只读迁移；**历史 M5 硬门 LOC ≤4,780 / IDE-CI ≥400 / SUS ≥85 经用户确认如实标注未达成 / 未执行** |
| Phase 1（自动化收尾·度量校准） | 页内任务事件探针（仅内存、无上报）、任务指标/用户研究计分/K 一致性矩阵/S 故障注入矩阵脚本、R/E 口径诊断、parity 任务 4 桩模型夹具与任务 6 临时 Git 仓库夹具、门禁扩展 | **回滚点 = revert Phase 1 提交**（探针/埋点/脚本与门禁基线；无产品功能开关） | parity 96/96（5 跳过）、UX 静态 53/53、门禁 27/27 通过；LOC 13,979（≤13,980 棘轮）；真实 Electron 采样、n≥4/n≥8 用户研究、路线/口径签字待人工 |

## 7. P6 发布评审清单与回滚预案

**可自动复核的发布门禁（提交前必须全绿）**
1. `node scripts/check_ide_ci.mjs --require-parity` → 27/27 通过（预算/复杂度/计数器棘轮、Web 语法、48 项 UI 令牌、快捷键 82/82、IDE UX 静态 53/53、13 域 parity 96/96、a11y 缺名称 0 / 小命中区 0、任务探针 1/2/5/8 完整、K 一致性 proxy 21/21、S 故障注入 15/15）。
   > Phase 1 自动化收尾（2026-12-22）：T1 任务事件探针、T2 任务指标（含 C 代理信号）、T3 用户研究计分工具（无真实数据时不伪造）、T4 K 一致性矩阵 21/21、T5 S 故障注入矩阵 15/15 + 防丢失守卫、T6 R/E 口径诊断（不改 F 公式）与 n≥30 headless 采样、T7 任务 4 桩模型 + 任务 6 临时 Git 仓库夹具（`d12.git_interactive`，跳过项 6→5）、T8 门禁/基线更新（27/27、UX 53/53、gates 96/53/跳过上限 5、`phase1_calibration` 归档）已完成；**待人工**：Electron 实机 n≥30、n≥4 预测试/n≥8 用户研究、路线 A/B 与 R v1.1 签字。详见 `phase1-report.md` 与 NOTES.md 同名条目。
2. `cd ts; .\node_modules\.bin\tsc.exe --noEmit --noUnusedLocals --noUnusedParameters` → 0 error；`..\runtime\bun\bun.exe test tests/unit` → 919 pass。
3. `node scripts/check_web_syntax.mjs`、`node scripts/check_ui_tokens.mjs`、`node scripts/hotkeys_test.js` 通过。
4. `data/eval/ide-ux/` 本地产物：`parity-report.json` / `ide-parity-report.md` / `baseline.json` / `ide-metrics.json` 已刷新（data 默认 gitignored，发布评审时保留本地产物）。

**仍需人工 / 真实环境复核（当前自动化不覆盖，发布前逐项打勾）**
- [ ] 重启桌面应用后人工冒烟：启动、窗口生命周期、IDE 打开/保存/关闭拦截。
- [ ] Electron 真实内置浏览器预览（WebContentsView）与 PDF/Word/PPT 阅读器；`d10.browser_preview_electron` 跳过。
- [x] Git 临时仓库夹具：暂存 → diff 审阅 → AI 提交信息（桩）→ 提交已由 `d12.git_interactive` 自动覆盖；远端同步/凭据、分支/历史/丢弃等写操作与真实模型生成提交信息仍需人工复核。
- [ ] 调试会话（Node/CDP、Python debugpy）与 gcc/clang/LaTeX 构建链；`d08.debug_session`、`d09.build_chain` 跳过。
- [ ] 配置真实 `light_model` 后的 AI Tab 补全 / `Ctrl+I` 内联改写端到端（无模型零请求已自动覆盖）。
- [ ] 真实崩溃/断电后的恢复条与草稿恢复（parity 通过 API 模拟校验）；`#` 引用 / VS Code 导入与 `?` 快捷键改键 UI。
- [ ] n≥8 真实用户对照研究（SUS / UEQ / NASA-TLX + 8 任务计时）→ 写入 `data/eval/ide-ux/`，当前**未执行**。

**已接受的风险与未达标硬门（用户确认，不阻塞本次代码收尾）**
- 代码量 13,979 行（P6 基线 13,980），高于 M5 目标 4,780 / 硬门 4,821；后续若要做减量，需另立任务并保持 13 域 parity 100%。
- IDE-CI 最新报告 106.81（P6 140.23；受任务 3 pyright 实测 vs P0 fallback 环境差异影响），低于目标 ≥400；C/K/S 维度缺少主观实测，E 维度仍是自动回放墙钟。
- SUS ≥85 与 n≥8 主观研究未执行；不伪造数据。
- 6 个 parity 跳过项依赖真实 Electron/Git/外部工具链环境。

**回滚预案**
1. 代码回滚：`git revert` 本阶段提交即可恢复收尾前状态；IDE 产品功能代码自 P5 通过后未在 P6 修改，风险局限于门禁脚本与 CI/文档。
2. 工作区数据：快照 `gm.ide.workspace` v1 向后兼容；若需回退到更早版本，旧 localStorage 键未删除，快照损坏时自动回退默认布局并备份 `gm.ide.workspace.bak`。
3. 发布阻断：若人工清单出现数据丢失 / 未保存拦截失效 / 冲突三选一异常，立即停止发布并回退到上一个通过阶段提交（P5 `6d8a100`）。
