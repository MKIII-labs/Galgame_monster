# IDE-CI 达标优化方案 · 阶段 2（体验优化）收尾报告

- 生成日期：2026-12-22
- 依据：`ide-ux-optimization-plan/ide-ci-optimization-plan.html`、`feature-contract-matrix.md`
- 原则：不改冻结的 F 公式与目标值（F≤0.25 / IDE-CI≥400）；C/K/S 未获 v1.1 口径签字前继续按 1.00 保守计入；不伪造主观数据；真实用户数据零改动（所有 parity/测试使用临时 `GM_DATA_DIR` 与临时夹具，结束后清理）。

## 1. 阶段目标对照（如实记录）

| 指标 | 阶段 2 目标 | 本轮实测 | 状态 |
|---|---|---|---|
| R 反馈与响应 | ≤0.45 | **0.7385**（P0 基线 0.748；key_to_frame 34.6/34ms、palette_filter 18.2/17.6ms 已贴近 2×rAF 帧量子下限） | 未达标（需 v1.1 口径评审） |
| E 任务效率 | ≤0.45 | **0.4207**（任务 3 诊断 2045ms→138ms；任务 4/6 有夹具） | 达标 |
| C 认知负荷 | ≤0.55 | 仍按 **1.00 占位**；代理计数与 UX 改造已归档，NASA-TLX 需真实受试者 | 未达标（人工/治理阻塞） |
| K 一致与可预期 | ≤0.45 | 仍按 **1.00 占位**；K 自动化 proxy **25/25**（含焦点归还矩阵） | 未达标（口径待签字） |
| S 稳定与可恢复 | ≤0.30 | 仍按 **1.00 占位**；S 故障注入 **17/17**、防丢失编辑守卫通过、夹具恢复耗时 **21ms** | 未达标（口径待签字） |
| A 无障碍与包容 | ≤0.15（0 缺陷） | **0 缺陷**（可见控件 28，缺名称 0、小命中区 0，对比度 48 项通过） | 达标 |
| F / IDE-CI | F≤0.42 / IDE-CI≥238 | **F=0.6688 / IDE-CI=149.53** | 未达标 |
| 代码量 LOC | ≤11,500 | **13,887**（CSS 927→513；功能新增与清理抵消后较阶段 1 的 13,979 净减 92 行，≤13,980 棘轮） | 未达标 |
| CSS 令牌化/去重 | ≤600 行 | **513 行**（合并 44 条重复 `.hidden` 规则 + 清理未使用类 + 紧凑规则行） | 达标 |
| parity | ≥93 全通过 + 补 2 跳过项 | **105/105 通过 / 0 失败 / 3 跳过**（`d08.commands_guard`、`d13.reference_and_vscode` 补齐） | 达标（跳过 5→3） |
| 纯键盘 8 任务 | 100% | `p2.keyboard_eight_tasks` **8/8 通过** | 达标（自动化替代） |
| SUS 试点 ≥78 | 真实用户 | 未执行（无受试者，**未伪造**） | 未达标（人工） |

> 结论：阶段 2 **体验优化代码与自动化门禁已完成并全绿**；但冻结口径下的 F/IDE-CI/R/LOC 与 C/K/S 合入指标未达到阶段 2 门槛，需 v1.1 口径评审、n≥8 用户研究与持续减量（路线 A）继续推进。本报告不宣称阶段 2 数值目标已达成。

## 2. 已实现的体验优化（按 C/K/S/R/E/A）

### C 认知负荷
- 命令面板按任务分组：`最近使用 / 当前上下文 / 打开与导航 / 搜索与替换 / 审阅与 AI / 终端与运行 / 预览与导出 / 文件与保存 / 视图与面板`，每组标题显示 `可用数/总数`；空结果给出「清空搜索」下一步。
- 当前上下文推荐（Markdown / Python / 审阅打开 / 终端打开 / 预览打开）置顶为「当前上下文」组；不可用命令保留禁用原因。
- 快捷键 HUD：新增 `快捷键 HUD` 命令（同源 `global.help`），状态栏 `?` 入口复用 `?` 面板并随改键重新渲染；HUD/帮助说明补审阅术语（保留 = 接受改动，撤销 = 拒绝改动）。
- 首次使用引导卡 `#ide-guide`：只出现一次、可关闭、可在命令面板重新打开；展示当前键位（随改键同步）。
- 问题面板就地下一步：诊断进行中显示「正在分析当前文件…（pyright）」并保留旧结果，避免误报为空；问题行支持 `role=button` + `Tab/Enter/Space` 定位。

### K 一致与可预期
- 焦点归还矩阵：补齐标签右键菜单焦点归还（记录触发标签）、底部面板关闭回编辑器、审阅中心关闭回触发元素、预览错误卡重试/关闭回编辑器、AI 草稿关闭回编辑器；由 `p5.focus_return_matrix` 六项逐一断言。
- 恢复一致性：草稿/崩溃恢复条保持非模态与焦点可达；审阅队列快照恢复、工作区快照迁移维持原回归；`d13.workspace_snapshot_migration` 仍通过。
- 快捷键冲突扫描：`hotkeys_test.js` 扩展真实注册表跨作用域同键扫描（已知 9 组分流白名单，新增冲突需评审），83/83 通过；改键后工具栏/命令面板提示同步仍通过。
- 冲突/撤销回归：冲突三选一、替换 dry-run/事务撤销、审阅批量失败回滚、内联改写撤销原测试全部保留通过。

### S 稳定与可恢复
- 草稿完整性：新增 FNV-1a 校验和、截断标记、`v=2` 草稿存储与 v1→v2 无损迁移；校验异常/截断草稿在恢复条明确标注且不自动写盘。
- 超长草稿不再整份跳过：工作区截断到 400KB 并保留 `truncated` 标记，恢复时提示只恢复前缀。
- 读盘异常与恢复更安全：恢复前先用 `/api/sandbox/exists` 判缺失；网络/权限等非「不存在」错误标记为 `unknown`，恢复不自动写盘；外部修改/缺失分支保持原语义。
- 恢复观测：`GMIDE.recovery.stats()` 记录 `lastRestoreMs / restoreCount / retryCount / lastError`；恢复失败重试按钮计数；夹具恢复 21ms（≤1s 目标）。
- 故障注入矩阵由 15 → **17** 场景（新增草稿完整性/迁移、未知磁盘状态不写盘+失败重试），且校验和/截断/未知状态/重试均有 parity 断言；控制台/未知运行时错误 0。

### R 反馈与响应
- 打开/切标签：`ideSyncTabsActive` 仅同步激活态不重建标签栏；成功打开时减少一次标签栏重绘；`idePushRecent` 首项未变时跳过写盘与欢迎页重绘，且仅在欢迎页可见时重绘；面包屑/树同步/差异按钮延后一帧，不占首帧。
- 命令面板：列表渲染改为一次模板构建（`innerHTML` 转义）+ 80 项上限，打开/筛选更轻。
- 导出：Markdown 导出样式内联做内存缓存与并行读取，避免每次导出重复抓取 CSS。
- IDE 模式暂停右侧新首页大面积漂移/光标动画（软件渲染下避免持续重绘抢帧），并补齐空聊天场景的帧率稳定性。
- 实测（headless n=30）：`open_editable` 42.8→21.5ms、`tab_switch` 35.6→22.3ms、`palette_open` 24.3→15.8ms、`open_skeleton` 3.8→2.4ms、`preview_first_frame` 5.8→4.1ms；longtask 6 次/最大 239ms → 5 次/最大 120ms；绝对门槛（键击≤50 / 骨架≤50 / 可编辑≤200 / 切标签≤80 / 面板≤80ms）全过。`key_to_frame` 34.6ms 与 `palette_filter` 18.2ms 受 2×rAF 帧量子下限约束，相对口径需 v1.1 双报评审。

### E 任务效率
- 语言服务预热：进入 IDE/切换沙箱时后台请求 `/api/ide/lsp/status` 预热 pyright 会话；后端 `/api/ide/lsp/status` 支持带 `session_id` 时懒启动预热（不阻塞返回）。
- 任务 3 实测 2045ms → 138ms（诊断接口 57ms），E 维度摩擦比从 1.7464 → **0.4207**（阶段 2 目标 ≤0.45 达成）。
- 预览/导出：新增单命令「预览并导出 Markdown 为 HTML」（打开预览→复用缓存→导出），预览与导出共享 `mdRenderBody`/CSS 缓存。
- 终端：新增「终端：切换到下一个/上一个终端」命令并进入当前上下文推荐；终端新建/切换/中断/重启/关闭原回放保持通过。
- 问题面板：加载态、键盘定位、保存后自动重新诊断（`p2.problems_keyboard_locating`）通过。
- 任务 4/6 夹具沿用阶段 1：任务 4 桩模型、任务 6 临时 Git 仓库（`%TEMP%/gm-parity-git-*`，结束清理）。

### A 无障碍与包容
- 维持 0 缺陷（缺名称 0 / 小命中区 0 / 对比度 48 项通过 / 减弱动效规则保留）；新增引导卡/HUD 按钮均有 `aria-label`/文本与 ≥24px 命中区。
- 新增纯键盘 8 任务可达检查 `p2.keyboard_eight_tasks`（树 / 标签 / 命令面板 / 搜索 / 审阅 / 预览 / 终端 / 恢复条）8/8 通过；恢复条区域语义 `role=region` + `aria-label`。

## 3. 门禁与验证（本地产物）

- `node scripts/ide_parity.mjs --url http://127.0.0.1:<临时端口>/`（隔离 `GM_DATA_DIR`，非真实 data）→ **105/105 通过，0 失败，3 跳过**；console=0 / runtime_unknown=0；已知 Monaco 噪声不计失败。
  - 剩余跳过 3 项：`d10.browser_preview_electron`、`d08.debug_session`、`d09.build_chain`（Electron/外部工具链人工清单）。
  - 任务耗时：任务 1 1531ms、2 964ms、3 138ms、4 49ms、5 1121ms、6 3352ms、7 942ms、8 6623ms；任务探针事件 146、0 错误。
- `node scripts/check_ide_ux.mjs` → **61/61**。
- `node scripts/check_ide_ci.mjs` → **27/27**（含 `--require-parity` 校验通过）。
- `node scripts/check_ide_consistency.mjs` → **25/25**（proxy=1）；`node scripts/ide_fault_matrix.mjs` → **17/17** + 防丢失守卫 true。
- `node scripts/ide_metrics.mjs` → **F=0.6688 / IDE-CI=149.53**（R 0.7385、E 0.4207、C/K/S 1.00 占位、A 0；`phase2_calibration` 已归档自动化代理，未改 F）。
- `node scripts/check_ide_budget.mjs` → **13,887 行**（≤13,980 棘轮；CSS 513 行 ≤600）。
- `node scripts/check_web_syntax.mjs` → 144 文件通过；`check_ui_tokens.mjs` → 48 项通过；`hotkeys_test.js` → 83/83。
- `cd ts; .\node_modules\.bin\tsc.exe --noEmit --noUnusedLocals --noUnusedParameters` → 0 error；`bun test tests/unit` → **922 pass / 0 fail**（136 文件）；`lsp-stub` 通过。
- 安全约束：所有 parity/测试只操作临时 `GM_DATA_DIR` 与临时夹具；未对真实 `data/` 调用删除/恢复/备份写入；验证结束后临时服务已停止。

## 4. 未达成项与下一步（不掩盖）

1. **LOC ≤11,500 未达成（13,887）**：本轮 CSS 去重 −424 行、清理 44 条重复 `.hidden` 后，新增体验能力约 +332 行 JS，净减 92 行；后续按路线 A 继续做真实整合/去重（目标 11,500 → 9,000），不靠改名搬家/删功能/压缩注释达线。
2. **R ≤0.45 未达成（0.7385）**：`key_to_frame` 与 `palette_filter` 接近 2×rAF 帧量子下限，需按阶段 1 T6 的口径评审（绝对门槛保留 + 帧量子/事件处理成本双列）形成 v1.1 决议；本轮绝对门槛全部通过，列表/打开/切标签/预览均有可量化改善，longtask 最大 239→120ms。
3. **C/K/S 占位未清零**：自动化代理（C 探针计数、K 25/25、S 17/17）已归档到 `phase2_calibration`，但 NASA-TLX / SUS / n≥8 真实研究、Electron n≥30 实机采样与口径签字仍需人工；未获批准前不改 F 公式。
4. **SUS 试点 ≥78 未执行**：需要真实受试者（`scripts/ux_study_score.mjs --template` 导出模板，写入 `data/eval/ide-ux/ux-study.json` 后计分）；不以自动回放替代。

## 5. 复现命令

```powershell
# 建议使用隔离数据目录启动测试服务（示例，勿指向真实 data）
$env:GM_DATA_DIR = "<临时目录>/data"; $env:GM_PORT = "63092"; $env:GM_TOKEN = "test"
cd ts; ..\runtime\bun\bun.exe run apps/server/src/index.ts
# 另开终端（仓库根目录）
node scripts/ide_parity.mjs --url http://127.0.0.1:63092/ --port 9393
node scripts/ide_task_metrics.mjs
node scripts/check_ide_consistency.mjs --json
node scripts/ide_fault_matrix.mjs --json
node scripts/ide_metrics.mjs
node scripts/check_ide_ux.mjs
node scripts/check_ide_ci.mjs --require-parity
```
