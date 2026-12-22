# IDE-CI 达标优化方案 · 阶段 1（度量校准与门禁固化）收尾报告

- 生成日期：2026-12-22
- 依据：`ide-ux-optimization-plan/ide-ci-optimization-plan.html`、`feature-contract-matrix.md`
- 原则：不改冻结的 F 公式与目标值（F≤0.25 / IDE-CI≥400），不伪造主观数据；新增度量以独立字段归档，合并进 F 需口径评审 v1.1。

## 1. 任务完成情况（T1–T8）

| 任务 | 状态 | 证据 / 说明 |
|---|---|---|
| T1 页内任务事件埋点 | 完成 | `web/ide-probe.js`（仅内存、无网络上报）；core/kernel/palette/search/term/review 埋点；`window.__ideTaskMetrics` |
| T2 E 任务实测与双列 | 完成（原型+扩展） | `scripts/ide_task_metrics.mjs`；任务 1/2/3/5/6/7/8 回放、任务 4 桩模型 partial；旧墙钟/探针耗时双列；C 代理信号 `c_signals` |
| T3 C 认知负荷采集 | 工具完成，真实研究待人工 | `scripts/ux_study_score.mjs`（SUS 10 题、NASA-TLX raw、任务成功率/中位耗时；`--template`）；探针代理计数已入 `phase1_calibration.C`；n≥4 预测试/n≥8 研究需真实用户，**未伪造** |
| T4 K 一致性矩阵 | 完成（自动基线） | `scripts/check_ide_consistency.mjs`：五类共 **21/21** 通过（proxy=1） |
| T5 S 故障注入矩阵 | 完成（自动基线） | `scripts/ide_fault_matrix.mjs`：**15/15** 场景通过，防丢失编辑守卫通过（≥10 场景目标达成） |
| T6 R 口径校准与采样 | 部分完成 | `r_analysis` / `e_analysis` 口径诊断已输出；headless CDP 采样 n=30（key 34.3/50、skeleton 2.3/50、editable 25.3/200、tab 28.5/80、palette 15.8/80ms）；**Electron 实机 n≥30 待人工**（二进制 `desktop/node_modules/electron/dist/Galgame_monster.exe` 存在，但未做桌面自动化） |
| T7 任务夹具补齐 | 完成（桩/临时仓库） | 任务 4：`d05.ai_complete_task4`（桩 `/api/ide/complete` 返回建议并可取消）；任务 6：`d12.git_interactive`（在 `%TEMP%/gm-parity-git-*` 内 `git init`，base 临时会话执行 暂存→diff→AI 提交信息（桩）→提交，结束删除临时会话与临时仓库，**不触碰用户资料库/真实仓库**）；跳过项由 6 降至 **5** |
| T8 持续门禁与归档 | 完成 | `check_ide_ci.mjs` → **27/27**；`check_ide_ux.mjs` → **53/53**；`ide_ci_baseline.json` gates：parity 96 / UX 53 / 跳过上限 5 / LOC 13,980；`ide_metrics.mjs` 增 `phase1_calibration`（C/K/S 代理归档，未合入 F） |

## 2. 本轮实测数据（2026-12-22）

- Parity：**96/96 通过，0 失败，5 跳过**；控制台错误 0 / 未知运行时错误 0。
  - 剩余跳过：`d10.browser_preview_electron`、`d08.debug_session`、`d09.build_chain`、`d08.commands_guard`、`d13.reference_and_vscode`（均为真实环境/人工清单）。
- 任务探针（6 个任务有探针耗时，0 错误，总事件 146）：
  - 任务 1 2192.4ms/34 事件；任务 2 4476.4ms/3；任务 4 27ms/5；任务 5 4797.2ms/11；任务 6 2933.3ms/0；任务 8 7338.6ms/10。
- K 一致性 proxy：21/21；S 故障注入：15/15 + 防丢失编辑守卫。
- 代码量：**13,979 行**（≤13,980 棘轮；M5 目标 4,780 / 硬门 4,821 仍未达成）。
- IDE-CI（冻结公式，不作优化宣称）：最新报告 F=0.9363 / IDE-CI=106.81；E 维 f=1.7464 受任务 3 pyright 实测（2045ms）与 P0 fallback 基线（264ms）环境/范围差异影响，`e_analysis` 已标离群；R f=0.748；C/K/S 仍按 1.00 占位（基线值见 `phase1_calibration`），A f=0。

## 3. 阶段 1 验收标准对照

| 验收项 | 阶段 1 要求 | 当前结果 |
|---|---|---|
| R | 口径评审包 + Electron n≥30；绝对门槛全过 | 口径诊断包已出；绝对门槛全过；headless n=30 完成；**Electron n≥30 未执行（人工）** |
| E | T1/T2 埋点上线；8 任务覆盖说明（含 4/6 计划） | 已上线；8 任务均有回放记录（任务 4/6 为 `replayed_partial`），P0 基线缺任务 4/6 耗时不改 F |
| C | C≤0.85 且基线完整 | 计分工具与代理计数就绪；TLX/SUS 基线需 n≥4 预测试（人工），**未达** |
| K | K≤0.80 且基线完整 | 自动 proxy 21/21=1.0 已归档；未合入 F（口径评审后处理） |
| S | S≤0.75 且基线完整；故障注入≥10 场景 | 15/15 场景、丢失编辑守卫通过；未合入 F |
| 门禁/产物 | CI 全绿、可重跑复算、无手工改数 | parity 96/0/5、UX 53/53、门禁 27/27、指标脚本可重跑 |

**结论**：阶段 1 自动化可完成部分已收尾（T1/T2/T4/T5/T7/T8 + T3 工具 + T6 诊断）；阻塞项集中在真实用户研究（n≥4 预测试、n≥8 正式研究）与 Electron 实机采样，以及两项治理签字。

## 4. 治理建议（待确认，不改当前数据）

1. **路线选择**：建议按方案推荐走 **路线 A（体验优先）**：LOC 棘轮不增长（保持 ≤13,980），阶段 2 ≤11,500、阶段 3 ≤9,000；历史 ≤4,780 转为后续独立减量项目，不阻塞 IDE-CI/SUS 验收。
2. **R 口径 v1.1**：保留绝对门槛与原始 p95，新增「帧量子下限（约 33.3ms）/事件处理成本」双列说明；相对目标 R≤0.25 需明确双报口径后再评审，**不在未签字前修改 F 公式**。
3. **C/K/S 合入 F**：先完成 n≥4 预测试并冻结真实基线，再经评审决定 K/S/C 的具体摩擦比口径（避免把代理计数当主观量表）。

## 5. 仍需人工 / 真实环境（未伪造）

- n≥4 预测试（NASA-TLX + SUS）与 n≥8 对照研究：用 `node scripts/ux_study_score.mjs --template` 导出模板，数据写入 `data/eval/ide-ux/ux-study.json` 后 `node scripts/ux_study_score.mjs` 计分；`check_ide_ci` 自动读取 SUS（n≥8 且 ≥85 才标记达标）。
- Electron 实机性能采样 n≥30（当前为 headless Edge/Chromium）。
- 真实轻量模型端到端 AI 补全与 AI 生成提交信息（当前用桩响应验证 UI 链路）。
- 剩余 5 个跳过项：Git 以外的 Electron 内置浏览器/PDF、真实调试会话、构建链、`#` 引用/VS Code 导入。

## 6. 复现命令

```powershell
# 启动服务后
node scripts/ide_parity.mjs --url http://127.0.0.1:<port>/ --port <cdp-port>
node scripts/ide_task_metrics.mjs
node scripts/check_ide_consistency.mjs --json
node scripts/ide_fault_matrix.mjs --json
node scripts/ide_metrics.mjs
node scripts/check_ide_ux.mjs
node scripts/check_ide_ci.mjs --require-parity
```
