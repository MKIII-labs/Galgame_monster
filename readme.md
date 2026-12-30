# Galgame_monster

![Platform](https://img.shields.io/badge/Platform-Windows-0078D4?logo=windows&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-Bun-3178C6?logo=typescript&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.13%20bundled-3776AB?logo=python&logoColor=white)
![Stack](https://img.shields.io/badge/Stack-TS%20%2B%20Python%20%2B%20Vanilla%20JS-000000)
![LLM](https://img.shields.io/badge/LLM-OpenAI%20Compatible%20%2F%20Anthropic-412991)
![Version](https://img.shields.io/badge/Version-3.14.0-2ea44f)

> **本机运行的 AI 工作台**：对话、文件 Agent、VS Code 风格 IDE、文档阅读与翻译、长期记忆、日程任务、手机访问与功能大厅集中在同一个界面。程序在本地运行，模型走你自己的 API，数据全部留在 `data/`。

**文档定位**：本文件是**面向开发者与二次开发的架构说明书**，优先回答「系统怎么运转、模块如何协作、数据往哪里流、改动要同步哪些契约」；应用内「设置 → 帮助」是面向使用者的功能说明。本文描述的是当前代码（2026-12-30，版本 3.14.0）。

## 文档地图

| 文档 | 用途 |
| --- | --- |
| `readme.md`（本文件） | 架构、运行机制、数据流、契约、开发与二次开发指南 |
| `CHANGELOG.md` | 版本变更记录（3.6.0–3.14.0） |
| `NOTES.md` | 开发过程中的问题、决策、踩坑与验证记录（实现笔记，体量大，按需检索） |
| `architecture.html` | 面向项目发起者的单文件复刻手册（阶段验收与清单） |
| `web/css/DESIGN.md` | UI 设计体系：令牌、组件层、对比度/触控约束 |
| `docs/`（本地忽略） | 各专项调查、审计、A/B 报告与回放产物 |

## 3 秒速览

| 维度 | 现状 |
| --- | --- |
| 是什么 | Windows 桌面端本地 AI 工作台：Electron 窗口壳 + Bun/TS 单一常驻后端 + 原生 Web UI（无框架、无构建）+ 按需 Python 插件运行时 |
| 怎么启动 | 双击 `Galgame_monster.bat`；Electron 主进程拉起 TS 后端与迁移网关；源码开发用 `runtime\bun\bun.exe desktop\main.js` |
| 入口 | 本机浏览器 / CLI 走迁移网关（对外端口）；手机走按需开启的独立 HTTPS 网关；两者都转发到同一个 TS 后端 |
| 状态与数据 | `data/` 下：JSON/JSONL/Markdown + SQLite（`assistant.db`、`stock.db`）；会话事实源为 `data/sessions/<sid>/events.jsonl` |
| 模型 | 任意 OpenAI 兼容接口，或 Anthropic 原生协议；轻量任务可单独配 `light_model` |
| 当前基线 | TS 单测 **1036 pass / 149 文件**、集成 **91/91**、Python pytest **4 项**、Web 语法 **155 文件**、UI 令牌/对比度 64 项通过 |

---

## 目录

1. [项目目标与边界](#1-项目目标与边界)
2. [总体架构与模块地图](#2-总体架构与模块地图)
3. [启动、进程与生命周期](#3-启动进程与生命周期)
4. [请求入口、鉴权与分发](#4-请求入口鉴权与分发)
5. [对话内核：回合生命周期](#5-对话内核回合生命周期)
6. [上下文工程与提示缓存](#6-上下文工程与提示缓存)
7. [工具系统、沙箱与审批](#7-工具系统沙箱与审批)
8. [计划、提问、验收与完成](#8-计划提问验收与完成)
9. [子代理与自动派发](#9-子代理与自动派发)
10. [记忆、知识、搜索与多模态](#10-记忆知识搜索与多模态)
11. [前端架构与渲染管线](#11-前端架构与渲染管线)
12. [IDE、变更审阅与预览](#12-ide变更审阅与预览)
13. [数据模型与持久化](#13-数据模型与持久化)
14. [扩展机制与周边子系统](#14-扩展机制与周边子系统)
15. [安全模型与边界](#15-安全模型与边界)
16. [开发、测试与发布](#16-开发测试与发布)
17. [二次开发指南](#17-二次开发指南)
18. [已知限制与技术债](#18-已知限制与技术债)
19. [附录：关键文件与配置索引](#19-附录关键文件与配置索引)
- [许可证](#许可证)

---

## 1. 项目目标与边界

### 1.1 实际目标

Galgame_monster 把「单人、本机、长期使用」的 AI 工作流集中在一个桌面窗口中：

- **连续工作流**：对话 → 读写本地文件 → 执行命令 → 阅读/翻译文档 → 记入知识库/笔记 → 排进日程/工作台，上下文、记忆与产物都在同一个应用内闭环。
- **可信的本地执行**：文件写入、命令执行与外部调用必须经过沙箱边界、审批档位、命令闸与可撤销记录；每个写入都能审阅与回滚。
- **长期记忆与可恢复**：跨会话的用户画像、知识库、笔记与会话记忆；长任务支持事件账本、检查点、断线重放与崩溃后继续。
- **单一常驻后端**：所有 HTTP、SSE、调度、静态资源与手机网关都在一个 Bun/TS 进程内完成，避免多运行时状态分叉（Python 仅保留插件生态与调试）。
- **可演进、可测试**：TS 严格类型 + 单测/集成/回放脚本 + CI 门禁；前端无构建、按需懒加载，便于直接改代码验证。

### 1.2 设计原则（阅读代码时的判断标准）

| 原则 | 在代码中的体现 |
| --- | --- |
| **本地优先、单用户** | 仅监听 `127.0.0.1`；无账号/云端同步；数据全部在 `data/`（`.gitignore`） |
| **受控入口** | 本机流量只经迁移网关；手机流量单独走 HTTPS/WSS 网关；网关零业务 |
| **事件溯源 + 物化缓存** | 会话事实源是 append-only 的 `events.jsonl`，`session_store/*.json` 是可丢弃/可重建的物化缓存；`thread.jsonl` 是独立的结构化回合账本 |
| **显式回合状态机** | `TurnRunner` 管理 `prepare → model → decide → execute → checkpoint → finalize`，每轮工具后落检查点 |
| **安全默认值** | 写工具只能落沙箱；读可绝对路径但屏蔽敏感目录；命令默认进 AppContainer / 命令白名单；审批档位默认 `ai` |
| **可验证与可回滚** | 写入前读校验、原编码/行尾保持、冲突检测、`ChangeSet` + `undoStore` 双写；审批与工具结果留证据链 |
| **缓存友好的提示组织** | 系统提示稳定段在前、动态段贴尾；工具 schema 会话内只增不减；临时提示不落库（详见 §6） |
| **按需加载与按需扩展** | 前端 `feature-loader` 按工作区分组懒加载；Skills / Hooks / MCP / Python 插件默认关闭或按需启用 |

### 1.3 边界与非目标

- **平台**：仅 Windows（系统通知、计划任务、AppContainer、uiautomation/内置浏览器桥等按 Windows 实现）。
- **非目标**：多人协作、云端同步、云端插件交易与审核、与 VS Code 插件生态兼容。
- **单用户本机**：`data/config.json` 中 API Key 等敏感配置为**明文**；`data/` 的目录权限就是你的安全边界。
- **程序关闭后**：定时工作流 / 任务不会运行（Windows 计划任务的提醒除外）；手机网关关闭后立即停止监听。
- **Python 不承载业务**：新增业务只写 TS；Python 只服务既有插件 ABI（`app/capabilities.py`、`app/store.py`）、语义检索宿主（`ts/tools/embed_host.py`）与 IDE 调试（`debugpy`）。

### 1.4 术语表

| 术语 | 含义 |
| --- | --- |
| **session（会话）** | 一个对话线程，`sid` 为目录名；包含 `messages`、摘要、压缩标记、计划等元数据 |
| **message（消息）** | 会话消息：`role` 为 user / assistant，assistant 可带 `blocks`、`tools`、`run_meta` |
| **turn（回合）** | 用户发起一次请求到最终落库的一整轮，对应一个 `runTurn` 与 `thread/turn` |
| **round（模型轮）** | 回合内的一次模型调用；有工具调用就进入下一轮，直到无工具或结束 |
| **block（块）** | 展示/回放层结构：`reasoning` / `tool` / `text` / `ask`，由 `blockRoles` 标注角色（过程 vs 正文） |
| **tool call / result** | 模型请求的工具调用与执行结果；结果以 user 消息回灌模型，并写入 `tools` 与账本 |
| **job / SSE 通道** | 一次 `/api/chat` 的运行任务；与 HTTP 连接解耦，断线后可用 `/api/chat/attach` 回放 |
| **thread ledger（线程账本）** | `data/sessions/<sid>/thread.jsonl`：turn / user / assistant / tool / approval / plan / compaction / checkpoint 的结构化事件流 |
| **checkpoint / `_progress`** | 流式过程中按节流写入的半成品 assistant 快照；强杀后转为 `interrupted + resume_pending`，可继续任务 |
| **plan（计划卡）** | 由 `update_plan` / `plan_patch` 维护的结构化活文档，`done_when_locked` 保护已批准判据 |
| **acceptance（验收）** | 可选的机检验收项 + `finish` 前的独立验收子代理（`qualityGate`） |
| **subagent（子代理）** | `explore` / `delegate` 拉起的只读或受控写入子会话；上下文隔离，结果摘要回注 |
| **Skill / Hook / MCP / Plugin** | 可配置扩展：技能包、生命周期钩子、Model Context Protocol 工具、Python 工具插件 |
| **spill（溢出文件）** | 超长工具结果落盘到 `data/spills/`，模型用 `read_tool_result` 按句柄取回 |
| **ChangeSet / undo** | 写入变更账本（`assistant.db` + `data/changes/blobs/`）与旧撤销栈（`data/undo/`）双写 |

---

## 2. 总体架构与模块地图

### 2.1 进程与组件拓扑

```mermaid
flowchart TB
  subgraph Entry["用户入口"]
    B["本机浏览器 / Electron 窗口"]
    C["CLI gm.js"]
    M["手机浏览器 web/m"]
  end
  E["Electron 主进程 desktop/main.js + launcher"]
  G["迁移网关 gateway（本机对外端口）"]
  S["Bun/TS 单一后端 server（内部随机端口）"]
  MG["手机访问网关 domain/mobile"]
  BB["内置浏览器"]
  STORE[("data/: JSON / JSONL / Markdown / SQLite")]
  PY["Python：插件 ABI / embed_host / debugpy"]
  EXT["模型 API / 搜索服务 / 外部站点"]
  E --> S
  E --> G
  E -. "WebContentsView + 本地 CDP 桥" .-> BB
  B --> G
  C --> G
  G -- "校验 token + 注入 X-Auth-Token + 转发" --> S
  M -- "HTTPS/WSS 局域网端口 57890（按需开启）" --> MG
  MG -- "端到端加密 + 反向代理回 127.0.0.1 主端口" --> S
  S --> STORE
  S -- "按需 spawn 子进程" --> PY
  S -- "HTTPS" --> EXT
```

- **常驻进程只有三个**：Electron 主进程、Bun/TS 后端、迁移网关（后两者由 Electron 拉起并托管）。
- **手机网关不是常驻入口**：只有用户在设置里点开启（`POST /api/mobile/enable`）才在 TS 进程内启动 HTTPS 监听，绑定局域网 IP，不经过迁移网关。
- **Python 按需 spawn**：插件工具每次调用起临时子进程（单行 JSON 协议）；语义检索与 `debugpy` 同理；没有 Python HTTP 服务。
- **内置浏览器**：Electron 主进程的 `WebContentsView` + 本地 CDP 桥（随机端口，写入 `data/.builtin-browser.json`）；TS 侧 `domain/computer/builtin.ts` 读取桥信息供 Computer Use 使用。

### 2.2 分层与依赖方向

| 层 | 位置 | 职责 | 约束 |
| --- | --- | --- | --- |
| 窗口壳 | `desktop/` | 单实例窗口、托盘、启动器、内置浏览器、窗口状态、系统对话框 | 不做业务决策；只拉起 TS + 网关并与之通过 HTTP/文件交互 |
| 迁移网关 | `ts/apps/gateway/src/index.ts` | 本机对外端口；`/api/*` 校验 token、替换鉴权头后转发；静态/分享/图卡透传 | 零业务逻辑、不 import domain；上游失败返回 502 |
| HTTP 接入层 | `ts/apps/server/src/{index.ts,http.ts,router.ts,static.ts,api/*.ts}` | 路由注册（副作用 import）、Host/Origin/token 校验、参数解析、响应/SSE、静态注入 | 不持有业务状态；业务逻辑下沉 `domain/` |
| 领域层 | `ts/apps/server/src/domain/`（含 `agent/`、`chat/`、`llm/`、`mobile/`、`changes/`、`share/`、`stock/`） | 会话/回合/上下文/压缩、工具/审批/沙箱、计划/验收/子代理、记忆/检索/阅读、IDE/审阅、工作流/调度、存储 | 被 `api/` 调用；不反向 import `api/`；纯函数尽量放独立模块便于单测 |
| 共享层 | `ts/packages/shared/src/` | 路径常量（`DATA_DIR`、`SESSIONS_ROOT` 等）、通用类型与纯工具 | 不依赖上层业务 |
| 前端 | `web/` | 原生 HTML/CSS/JS，无构建；全局脚本 + `feature-loader` 懒加载；只通过 HTTP/SSE/WS 通信 | 不直接访问文件系统；状态以服务端落库为准 |
| Python 生态 | `app/`、`ts/tools/embed_host.py` | 插件 ABI（`capability` 注册）、本地向量宿主、`debugpy` 被调试进程 | 只能由 TS 按需 spawn；插件需重启后加载 |

> 经验规则：新增能力时先判断属于哪一层——**路由/协议**放 `api/`，**业务状态与流程**放 `domain/`，**Windows/网络/算法细节**放 `domain/agent` 或对应子域，**共享常量**放 `packages/shared`。

### 2.3 全库目录地图

```text
Galgame_monster/
├─ Galgame_monster.bat        # 启动入口：调用 Electron 壳（Electron 主进程再拉起 TS + 网关）
├─ gm.js                      # 终端客户端：读取 data/server.json 连接运行中的应用
├─ version.json               # 版本唯一源（TS / Python / Electron 跟随）
├─ readme.md · CHANGELOG.md · NOTES.md · architecture.html
├─ desktop/                   # Electron 窗口壳
│  ├─ main.js                 # 单实例、窗口、托盘、before-quit/will-quit、启动 launcher
│  ├─ launcher.js             # 查找 Bun、分配 token/端口、spawn TS 与网关、存活监控、重启一次、退出清理
│  └─ builtin-browser.js      # WebContentsView 多标签内置浏览器 + 本地 CDP 桥
├─ ts/                        # Bun/TypeScript 后端（唯一常驻后端）
│  ├─ apps/server/src/
│  │  ├─ index.ts             # 入口：启动顺序、静态/分享/archify/api 分派
│  │  ├─ http.ts / router.ts / static.ts
│  │  ├─ api/                 # 51 个路由文件，按域拆分（chat / sessions / sandbox / ide / work / hall_* …）
│  │  └─ domain/              # 业务领域（见 §2.4）
│  ├─ apps/gateway/src/index.ts
│  ├─ packages/shared/src/    # paths.ts（DATA_DIR 等）与通用工具
│  ├─ tests/{unit,integration,fixtures}/  tools/
│  └─ scripts/                # 离线评测 / 统计脚本
├─ web/                       # 前端（无构建）
│  ├─ index.html              # 壳层、模板 <template>、注入占位符
│  ├─ feature-loader.js       # 按需加载分组
│  ├─ stream/                 # 发送/队列/停止/续写/断线恢复/消息操作
│  ├─ settings/               # 设置中心壳层 + 懒加载 panes
│  ├─ work/                   # 工作台
│  ├─ reader/                 # 阅读器子模块
│  ├─ ide-*.js                # IDE 核心与懒加载模块
│  ├─ css/                    # tokens / base / ide / ui / shell / …
│  ├─ m/                      # 手机端 PWA（独立页面，复用 common/markdown）
│  └─ vendor/                 # 本地内置 Monaco / KaTeX / pdf.js / ECharts / xterm / vis-network
├─ app/                       # Python 插件 ABI（store.py / capabilities.py）
├─ scripts/                   # 检查、回放、构建与桌面回归脚本
├─ resources/                 # 预设 Skill、评测夹具、术语包、可选语义模型
├─ eval/ · evals/             # 评测任务与基准夹具
├─ tests/                     # pytest（插件 ABI + 版本单一源）
├─ docs/                      # 本地开发笔记与专项报告（.gitignore）
└─ data/                      # 全部运行时数据（.gitignore，见 §13）
```

### 2.4 后端领域模块地图（`ts/apps/server/src/domain/`）

| 模块 | 关键文件 | 职责 |
| --- | --- | --- |
| 对话装配 | `chat/prepare.ts`、`chat/assembly.ts`、`chat/stepctx.ts`、`chat/nudge.ts`、`chat/blockRoles.ts`、`chat/runMeta.ts`、`chat/tldr.ts`、`chat/jobs.ts`、`chat/runtime.ts`、`chat/uiContext.ts` | 请求解析、提示装配、步骤提示、完成 nudge、过程/正文分块、运行元信息、TL;DR、job 与活跃会话管理 |
| 上下文与压缩 | `context.ts`、`compress.ts`、`tokens.ts`、`sessionCompact.ts`、`sessionMemory.ts`、`sessionFacts.ts` | 消息估算、工具结果边界/折叠、microcompact、历史压缩、摘要、会话记忆/事实 |
| 会话与账本 | `sessions.ts`、`events.ts`、`thread.ts`、`sessionTitle.ts`、`sessionStatus.ts`、`sessionTrash.ts`、`openSession.ts` | 事件溯源读写、物化缓存、会话列表/恢复、标题、状态与回收站、thread 账本投影 |
| 模型调用 | `llm/providers.ts`、`llm/stream.ts`、`llm/quick.ts`、`llm/modelRouter.ts`、`llm/text.ts`、`llm/json.ts` | OpenAI/Anthropic 协议适配、流式解析、非流式轻量调用、模型路由、内容归一化 |
| 工具与执行 | `agent/schemas.ts`、`agent/prompt.ts`、`agent/registry.ts`、`agent/validateArgs.ts`、`agent/runTool.ts`、`agent/writeTools.ts`、`agent/exec.ts`、`agent/approvals.ts`、`agent/approval.ts`、`agent/rules.ts`、`agent/sandbox.ts`、`agent/undoStore.ts`、`agent/worktree.ts`、`agent/spill.ts`、`agent/toolTrace.ts`、`agent/runner.ts`、`agent/guard.ts` | 工具 schema/提示/分组、参数校验、审批与 Guardian、沙箱与命令闸、写工具与撤销、worktree、溢出、追踪、回合状态机与失败熔断 |
| 计划/交互 | `agent/plan.ts`、`agent/asks.ts`、`agent/acceptance.ts`、`qualityGate.ts`、`autoDelegate.ts`、`delegate.ts`、`explore.ts` | 计划生命周期与审批、提问卡、验收项与 finish 验收、子代理与自动规划/复核 |
| 记忆/知识 | `memory.ts`、`profile.ts`、`knowledge.ts`、`knowledgeSearch.ts`、`kb.ts`、`notes.ts`、`tags.ts`、`memTool.ts` | 用户画像、记忆条目、知识图谱、笔记、统一检索、记忆工具 |
| 搜索/索引 | `searchFlow.ts`、`searchPlan.ts`、`searchEngines.ts`、`searchRank.ts`、`searchEvidence.ts`、`searchVerify.ts`、`searchStats.ts`、`codeindex.ts`、`repomap.ts`、`embed.ts`、`codesym.ts` | 联网搜索规划/抓取/引用审计、代码索引与语义检索 |
| 文档/多模态 | `docparse.ts`、`docRead.ts`、`reader*.ts`、`speech*.ts`、`stt.ts`、`sttWorker.ts`、`vision.ts`、`attachments.ts`、`uploads.ts`、`preview.ts`、`headlessPage.ts` | 文档解析/阅读/翻译/导出、语音识别与矫正、视觉、附件、预览 |
| IDE/变更 | `changes/{store,writeService,diffService,reviewService,textCodec}.ts`、`ideComplete.ts`、`ideEdit.ts`、`ideReview.ts`、`ideSearch.ts`、`lsp.ts`、`terminal.ts`、`git.ts`、`debugger.ts`、`diffview.ts`、`toolchain.ts` | 变更账本、差异/审阅、补全、搜索替换、LSP、终端、Git、调试、工具链 |
| 扩展/调度 | `hooks.ts`、`skills.ts`、`mcp.ts`、`pluginHost.ts`、`pluginManager.ts`、`workflow.ts`、`orchestrator.ts`、`scheduler.ts`、`taskEngine.ts`、`agenda.ts`、`agendaWrite.ts`、`calendar.ts`、`backup*.ts` | Hooks、Skills、MCP、Python 宿主、工作流、调度、工作台任务引擎、日程、备份 |
| 手机/分享/大厅 | `mobile/*`、`share/*`、`stock/*`、`geo.ts`、`mathArena.ts`、`mathCore.ts`、`interview.ts` | 手机 HTTPS/WSS 网关、分享页/导出、模拟股市、图寻、数学竞技场、模拟面试 |
| 配置/观测 | `config.ts`、`settings.ts`、`usage.ts`、`activity.ts`、`activityTime.ts`、`logger.ts`、`diagnostics.ts`、`observe.ts`、`runtimeGuards.ts` | 配置默认值与迁移、密钥掩码、用量统计、活跃时长、日志、诊断包、运行观测、崩溃兜底 |

### 2.5 一次交互涉及的模块协作（概览）

```text
web/ (chat.js + stream/stream-core.js)
  │ POST /api/chat  (X-Auth-Token)
  ▼
gateway ──► server index.ts ──► router ──► api/chat.ts
                                            │
              ┌─────────────────────────────┼──────────────────────────────┐
              ▼                             ▼                              ▼
      domain/chat/prepare.ts        domain/chat/assembly.ts        domain/llm/stream.ts
      (解析/策略/续写)              (提示分层/历史/压缩/预算)      (OpenAI/Anthropic 流式)
              │                             │                              │
              ▼                             ▼                              ▼
      domain/sessions.ts            domain/context.ts / compress.ts   tool calls → domain/agent/* + approvals
      events.ts + thread.ts         (triple: 预算/压缩/微压缩)          (执行/审批/计划/提问/验收/子代理)
              │                             │                              │
              └──────────────► api/chat.ts 收尾落库 ◄──────────────────────┘
                                  │
                    usage.ts / tldr.ts / sessionMemory.ts / sessionTitle.ts
```

---

## 3. 启动、进程与生命周期

### 3.1 启动链路（从双击到可交互）

1. **入口**：`Galgame_monster.bat` 启动 `desktop/node_modules/electron/dist/Galgame_monster.exe`（或 `electron.exe`）并传入 `desktop/main.js`；`gm --start` 也走同一路径。
2. **Electron 主进程**（`desktop/main.js`）：单实例锁；`app.whenReady` 后执行 `ensureIdentity()` → `launcher.start()` → 打开窗口；窗口关闭默认隐藏到托盘。
3. **启动器**（`desktop/launcher.js`）：
   - 清理残留 `data/server.json`；定位 Bun（`GM_BUN` → `runtime/bun` → PATH → `~/.bun`）并检查 `ts/node_modules`（缺失直接报错，无 Python 回退）；
   - 生成 token = `randomBytes(18).base64url`；读取首选端口 `data/app_port.txt` 并做 TCP 探测；
   - 先 spawn 后端：`bun run apps/server/src/index.ts`，环境 `GM_PORT=0`（由系统分配内部端口），等 stdout 出现 `[ts] serving <n>`（45s 超时，失败杀掉已启进程）；
   - 再 spawn 网关：`bun run apps/gateway/src/index.ts`，环境 `GM_GATEWAY_PORT`（首选或 0）、`GM_TS_PORT`、`GM_TS_TOKEN`，等 `[gw] serving <n>`（同样 45s 超时）；
   - 写 `data/server.json`（`{pid, port, token, started, code_stamp}`）与 `data/app_port.txt`；`data/app.log` 超过 8MB 启动时轮转。
4. **存活监控**：每 2s 一次 `watchTick` 检查两个子进程；异常退出时按原端口/token 自动重启一次，再次退出则 `onFatal` 弹窗。**没有 HTTP 健康探针**，只做进程存活检测。
5. **TS 后端初始化**（`apps/server/src/index.ts`，按顺序）：
   - `installProcessGuards()`（未捕获异常保护，1 分钟内 >5 次才退出）；
   - 重启后首屏模式强制 `ui_mode=solo`（同进程刷新保留原模式）；
   - `recover()`（工作台数据库幂等建表，上次未跑完任务转 `paused`）；
   - `startScheduler()`（15s tick）与 `startBackupAuto()`；启动清理旧提醒任务（延后 3s）；工作流定时 `tick()`（30s）；
   - `Bun.serve` 监听 `GM_HOST:GM_PORT`（默认 `127.0.0.1:52666`，`idleTimeout=60`）；
   - 打印 `[ts] serving <port>`，`setServerRuntime` 记录端口/token；
   - 启动维护（延后 2s，避开首屏）：STT 预热、设置迁移、Skill 预设播种、记忆索引重建、插件能力注册、**`startupRecover(activeSids())`**、附件/缓存清理、存储自动维护；
   - `SIGINT`/`SIGTERM`/`beforeExit` 时 `flushActiveCheckpoints()` + `flushSessionCaches()`。
6. **网关**：见 §4.1；起步后前端请求 `/api/*` 即进入正常工作流。

### 3.2 端口、token 与关键运行时文件

| 项 | 值/位置 | 说明 |
| --- | --- | --- |
| 本机迁移网关 | 默认 `52700`，优先 `data/app_port.txt`；`GM_GATEWAY_PORT` 可覆盖 | 对外唯一入口；仅 `127.0.0.1` |
| TS 后端 | 由 launcher 以 `GM_PORT=0` 分配内部端口；独立开发默认 `52666` | 只监听回环地址；手机网关反向代理目标 |
| 手机访问网关 | 默认 `57890`（`domain/mobile/common.ts`） | 设置中手动开启；绑定局域网 IP；HTTPS/WSS |
| 鉴权 token | `data/server.json.token` / 环境 `GM_TS_TOKEN`；后端自身 `GM_TOKEN` | 由启动器生成；前端通过首屏注入 `window.__TOKEN__` 获取 |
| 运行状态 | `data/server.json`、`data/app_port.txt`、`data/app.log` | 供 CLI、启动器、排障使用 |
| 窗口状态 | `data/.electron_profile/window-state.json` | 异常还原尺寸自动回退默认窗口 |
| 内置浏览器桥 | `data/.builtin-browser.json` | `{port, token}`，TS 侧 `domain/computer/builtin.ts` 读取 |

### 3.3 退出、关机与崩溃恢复

- **`before-quit`**：先调用 `GET /api/system/active`；若有活跃生成流则弹确认；随后 `POST /api/system/prepare-exit`（后端执行 `flushActiveCheckpoints()` + `flushSessionCaches()`）再退出。
- **`will-quit`**：同步调用 `launcher.stop()`，用 `taskkill /T /F` 结束 TS 与网关子进程并清理状态文件。
- **系统关机**：`prepareExitSync` 起短命进程发送同样 POST（最长 1.6s）。
- **启动恢复**：`startupRecover(activeSids())` 扫描 `_progress` 半成品快照，把上次运行中途退出的消息标成 `interrupted` + `end_reason.kind=resume` + `resume_pending`；用户点「继续任务」时 `resume=true`，由 `thread.resumeState` 把未完成的 pendingCalls 注入模型（详见 §5.2）。

### 3.4 Electron 壳的职责边界

`desktop/` 只提供桌面能力，不理解业务数据：

- 单实例锁、窗口/托盘/菜单、窗口尺寸归一化与恢复；
- `launcher.js` 的进程编排、token/端口、存活重启与退出清理；
- 内置浏览器 `builtin-browser.js`：`WebContentsView` 多标签、地址导航、权限策略（仅全屏）、本地 CDP/HTTP 桥（随机端口 + 一次性 token，仅监听 `127.0.0.1`）；
- 系统文件对话框/默认应用打开等通过后端 API 或 Electron IPC 提供（`domain/pickDir.ts`、`api/sandbox.ts` 的 `open_default` 等）。

---

## 4. 请求入口、鉴权与分发

### 4.1 迁移网关（`ts/apps/gateway/src/index.ts`，约 79 行）

- `Bun.serve` 只监听 `127.0.0.1:GM_GATEWAY_PORT`（默认 `52700`），`idleTimeout=255`。
- `OPTIONS` 一律返回 `403`。
- 仅对 `/api/*` 做鉴权：请求头 `X-Auth-Token` 必须等于 `GM_TS_TOKEN`，否则返回 `403 {"error":"unauthorized"}`。
- 转发时剥离逐跳头与 `x-auth-token`，注入上游 token，转发到 `127.0.0.1:GM_TS_PORT`；`redirect:"manual"` 不跟随重定向。
- 上游失败返回 `502 {"error":"upstream unavailable"}`；不对静态/分享/图卡做处理（它们以 URL 作为凭证，直接透传）。
- 网关**不做路由分派、没有业务 import、没有 Python 落回**；所有 `/api/*`、静态、`/share/`、`/archify/` 都由 TS 后端处理。

### 4.2 TS 后端入口（`ts/apps/server/src/index.ts` 的 `handle`）

| 路径/方法 | 校验 | 行为 |
| --- | --- | --- |
| `GET/HEAD /`、`/index.html`、`/legacy*` | `Host` 必须是 `127.0.0.1` / `localhost` | `serveStatic("index.html")` 注入 `%%TOKEN%%`、当前 `ui_mode`、`BOOT_HAS_MSG` |
| `GET/HEAD /static/*` | `Host` 校验 | 静态文件服务：版本化 URL、ETag/304、br/gzip 缓存 |
| `GET/HEAD /share/export/*` | `Host` 校验 | 导出产物（随机文件名即凭证；校验 `EXPORT_RE`） |
| `GET/HEAD /share/*` | `Host` 校验 | 分享预览页（URL 即凭证） |
| `GET/HEAD /archify/*` | `Host` 校验 | 对话内嵌图卡（`/archify/<sid>/<rel>`，`Cache-Control: no-store`） |
| `OPTIONS` 任意路径 | — | `403 forbidden` |
| `* /api/*` | `Host` 校验 + `X-Auth-Token === TOKEN` + `Origin` 同源（无 Origin 放行） | `router.get(method, path)` 精确匹配；未命中返回 404 JSON；处理异常返回 500 JSON |

- 路由表由各 `api/*.ts` 在模块加载时通过 `route(path, methods)` 注册，`index.ts` 用副作用 `import` 汇总；**重复注册会抛错**。
- 安全响应头与 JSON 压缩集中在 `http.ts`（`SECURITY_HEADERS`、≥8KB JSON gzip、统一错误格式）。未捕获异常由 `runtimeGuards.ts` 兜底。
- 没有中间件框架：鉴权/Host/Origin 在 `handle()` 统一完成，路由内部只关心业务。

### 4.3 API 通用约定

- **请求**：业务接口以 `POST` + JSON 为主（具体允许的方法由 `route(path, methods)` 声明）；必须带 `X-Auth-Token`。
- **响应**：普通接口返回 JSON；失败一般带 HTTP 状态码与 `{ "error": "..." }`（新接口可按需附带 `ok` 等字段，以各模块实际契约为准）。
- **长任务**：聊天、旁注、阅读等返回 `text/event-stream`，每行 `data: {...}`，空行分隔事件；聊天事件带 `_seq`。
- **前端默认超时 30s**；长任务路径使用不超时/独立连接（`core.js api()` 的 SLOW 规则与流式读取）。
- **路由分组**（完整列表以 `ts/apps/server/src/api/*.ts` 的 `route(...)` 为准，当前 350+ 条）：

| 域 | 主要文件 | 代表接口 |
| --- | --- | --- |
| 对话与上下文 | `chat.ts`、`context.ts`、`ask.ts`、`compose.ts` | `/api/chat`、`/api/chat/attach`、`/api/stop`、`/api/context/*`、`/api/ask/stream`、`/api/aside/stream`、`/api/compose` |
| 会话与状态 | `sessions.ts`、`state.ts`、`config.ts`、`settings.ts`、`system.ts`、`profile.ts`、`misc.ts`、`activity.ts` | `/api/session/*`、`/api/state`、`/api/config`、`/api/settings`、`/api/system/active`、`/api/system/prepare-exit`、`/api/usage`、`/api/usage/calls`、`/api/usage/export`、`/api/health` |
| Agent 与交互 | `agent.ts`、`sandbox.ts`、`explore.ts`、`events?`（`misc.ts`） | `/api/agent/{approve,undo,redo,accept,turn_undo,steps,rules,answer}`、`/api/interactions`、`/api/plan/review`、`/api/sandbox/*` |
| IDE 与变更 | `ide.ts`、`changes.ts`、`git.ts`、`debug.ts`、`codeindex.ts`、`anno.ts` | `/api/ide/*`（lsp/complete/search/term/preview/review/tex/c/py）、`/api/changes/*`、`/api/git/*`、`/api/debug/*`、`/api/codeindex/*` |
| 记忆与知识 | `memory.ts`、`kb.ts`、`knowledge.ts`、`notes.ts`、`skills.ts`、`profile.ts` | `/api/memory*`、`/api/kb/*`、`/api/knowledge/search`、`/api/notes/*`、`/api/skills/*` |
| 工作台与调度 | `work.ts`、`workflow.ts`、`tasks.ts`、`agenda.ts`、`calendar.ts`、`trajectory.ts` | `/api/work/*`、`/api/workflow/*`、`/api/tasks`、`/api/agenda`、`/api/calendar/events`、`/api/trajectory/*` |
| 阅读与附件 | `reader.ts`、`attach.ts`、`speech.ts`、`market.ts` | `/api/reader/*`、`/api/attach/*`、`/api/speech/*` |
| 扩展与外部 | `plugins.ts`、`mcp.ts`、`share.ts`、`deploy?`（`domain/deploy.ts`）、`mobile.ts`、`backup.ts`、`storage.ts`、`diagnostics.ts` | `/api/plugins`、`/api/mcp/*`、`/api/share/*`、`/api/mobile/*`、`/api/backup/*`、`/api/storage/*`、`/api/diagnostics/*` |
| 功能大厅 | `hall_stock.ts`、`hall_math.ts`、`hall_geo.ts`、`hall_interview.ts` | `/api/hall/stock/*`、`/api/hall/math/*`、`/api/hall/geo/*`、`/api/hall/interview/*` |

### 4.4 静态资源服务

- `static.ts`：读取 `web/` 白名单文件；HTML 注入 `%%TOKEN%%`/`%%UI_MODE%%`/`%%BOOT_HAS_MSG%%`；按构建/内容版本对 `/static` 资源加 `?v=` 供前端拼版本号，支持 ETag/304 与 br/gzip 缓存；无版本请求 `no-cache`。
- 首页 `index.html` 首屏脚本用 `defer` 顺序执行，业务模块通过 `feature-loader.js` 按组懒加载（详见 §11.2）。

### 4.5 手机访问网关（`domain/mobile/*`）

- **不随应用启动**：仅当 `POST /api/mobile/enable`（`api/mobile.ts`）调用 `gateway.start(port, mainPort(), serverToken())` 才启动；默认端口 `57890`，绑定局域网 IP。
- **TLS 与加密**：`domain/mobile/ca.ts` 用 `node-forge` 生成本地 CA 并签发证书，落在 `data/mobile/tls`；WebSocket 握手后 ECDH P-256 → HKDF → AES-256-GCM 加密帧。
- **配对与权限**：二维码 + 6 位校验码确认（`pairing.ts`）；设备私钥签名敏感接口（`identity.ts`/`devices.ts`）；`policy.ts` 白名单决定可访问路由；支持吊销、重置、审计与防火墙规则。
- **反向代理**：通过白名单校验后反向代理回 `127.0.0.1:<主端口>` 并注入 `X-Auth-Token`；单连接最多 4 并发；静态资源只服务 `web/m` 白名单文件与 `/ca.crt`。
- **客户端**：`web/m/` 是独立 PWA（`index.html/app.js/style.css/sw.js`），通过 WebSocket 帧 `T.REQ/RES_*` 复用请求/SSE，不开 `window.__TOKEN__`。

### 4.6 CLI（`gm.js`）

- 读取 `data/server.json` 的 `port`/`token`，直连本机迁移网关并带 `X-Auth-Token`；支持交互式多轮与单次问答，与应用共用同一会话与沙箱数据；`gm --start` 会先拉起应用。

## 5. 对话内核：回合生命周期

对话主链路集中在 `ts/apps/server/src/api/chat.ts`（约 4.5k 行，是当前最大的热点文件）。它负责把用户输入安全地送入「上下文装配 → 模型流式 → 工具循环 → 落库/事件」这条流水线；其它 domain 模块只提供纯函数或可复用能力。

### 5.1 请求受理与 job 解耦

1. `POST /api/chat`（`chat.ts` 末尾 `route`）：
   - `claimActive(sid)`（`domain/chat/runtime.ts`）保证**同一会话串行**：已有生成则返回 `409`；`parseChatRequest`（`domain/chat/prepare.ts`）解析请求体、`questionPolicy`（`ask` / `smart` / `auto`）等；压缩进行中也会返回 `409`；
   - `ensureJob/resetJob`（`domain/chat/jobs.ts`）为本次运行建 job 缓冲区；`setTimeout(() => run())` 把生成任务与 HTTP 请求解耦，再以 SSE 轮询 job 事件推给客户端。
   - 结果：**断开 SSE 不会停止生成**；任务仍在后台完成并落库，客户端可用 `/api/chat/attach` 回放（见 §5.6）；只有 `/api/stop` 或 `stop` 标志会中止本轮。
   - job 常量：`JOB_TTL=600s`、`JOB_MAX_EVENTS=4000`，每 5 秒推一条 `tick` 心跳。

### 5.2 `runTurn` 全流程

| 阶段 | 关键动作 | 主要文件/函数 | 对外事件 / 落库 |
| --- | --- | --- | --- |
| ① prepare | 解析引用（`specialRefs` / `filerefExpand` / `clientRefs`）与附件（保存到 `data/uploads/<sid>/`）；用 `mutateSessionSuffix` 追加用户消息（支持编辑重发 / version / regenerate 截断、`invalidateCompression`、`task_goal`）；写轨迹、`thread.turnStart`；创建 `TurnRunner` | `api/chat.ts`、`chat/prepare.ts`、`uploads.ts`、`sessions.ts`、`thread.ts`、`agent/runner.ts` | 事件 `session`；落库用户消息、thread `turn/start`、`user/message` |
| ② assemble | 读取 `getApiConf("chat")`；装配工具提示与系统提示（`buildToolPrompt` / `buildAgentPrompt`）；`baseSystemParts` 拆稳定段/动态段；`attachDynTail` 把动态尾与时钟贴到本轮最后一条 user 消息；`buildContextMessages` 拼 system + 摘要 + 历史 | `chat/assembly.ts`、`agent/prompt.ts`、`api/chat.ts` | 事件 `recalling`、`context`、`compressing` |
| ③ 预算与压缩 | `contextLimits` / `requestBudget` → 后台预压缩 → 工作集检查 / 同步压缩 → microcompact → `trimHistoryToBudget` 兜底（详见 §6） | `config.ts`、`context.ts`、`compress.ts`、`sessionMemory.ts` | 事件 `context`；写摘要与压缩标记 |
| ④ model | 按 `providerChain` 选模型，`streamChat` 流式调用；处理 reasoning / 正文增量 / 工具增量；重试、回滚、切备用、上下文溢出恢复 | `llm/providers.ts`、`llm/stream.ts`、`api/chat.ts` | `model_wait`、`model_ready`、`reasoning`、`delta`、`tool_stream`；失败时 `rewind`/`retry`/`warn` |
| ⑤ decide / execute | 解析工具调用 → 参数校验 → 审批 → PreToolUse Hook → 执行（只读并发预取）→ PostToolUse Hook → 组装结果消息回灌；处理特殊工具分支；每轮后写检查点 | `agent/validateArgs.ts`、`agent/approvals.ts`、`agent/runTool.ts`、`agent/writeTools.ts`、`agent/exec.ts`、`agent/hooks.ts` | `tool`、`tool_done`、`tool_output`、`approval`、`ask`、`plan*`、`acceptance_review`…；`_progress` 检查点、`thread.jsonl` |
| ⑥ finalize | 判定 `end_reason`；剥离裸调用标记；`mutateSessionSuffix` 写入最终 assistant 消息（正文、`blocks`、`tools`、`plan`、`timing`、`sources`、`usage`、`end_reason`、`run_meta`）；写 `thread.assistantMessage/turnEnd`；`runner.finish()`；后台标题/会话记忆/用量；推送最终事件与 TL;DR | `api/chat.ts`、`chat/runMeta.ts`、`chat/blockRoles.ts`、`sessions.ts`、`thread.ts`、`usage.ts`、`sessionTitle.ts`、`sessionMemory.ts`、`chat/tldr.ts` | `end_reason`、`replace`、`mem_write`、`timing`、`usage`、`done`；SQLite `usage_events`；thread `turn/end`；随后 `/api/events` 推 `tldr`/`title` |

补充规则：

- **轮次与续跑**：`agent_max_rounds=0` 表示不限工具轮数；`autoContinueReason` 在 Agent 模式下可自动续跑（`agent_auto_continue=-1` 默认开启、`agent_auto_continue_max=0` 不限次数）；无工具调用时会按需插入计划闸门、伪调用纠正、引用核验、未 `finish` 拉回（`FINISH_NUDGE`）、验收提醒、Stop Hook 等系统提示。
- **只读工具并行预取**：只读工具支持同轮并行预取（`agent_tool_parallel=true`、`agent_prefetch_max=24`、并发 workers 默认 10）；单轮工具调用条数不设硬上限。
- **最终消息合并**：`continue` 续写时会把上一段正文合并进同一条 assistant 消息，并偏移 `blocks` 的 `i/step`、写 `cont_marks`；正常恢复后的半成品也会以此方式补齐。
- **后台任务不污染主对话**：`autoTitleAfterTurn`、`maybeUpdateSessionMemory`、`autoTldrAfterTurn` 都发生在落库之后；TL;DR 走独立轻量请求，不修改主消息/历史/缓存命中。

### 5.3 `TurnRunner` 状态机与断点恢复

- `agent/runner.ts` 的 `TurnRunner` 显式记录阶段：`prepare → model → decide → execute → checkpoint → model → … → finalize`；合法迁移表 `ALLOWED` 在文件中定义；生产环境为宽松模式（违规记 `violations` 不抛错），严格模式供测试/评测复用。
- 每个工具轮后 `runner.checkpoint()` 写 `thread.jsonl` 的 `step/checkpoint`；`chat.ts` 的 `checkpointProgress()` 还会按 **1.5s 节流**（`STREAM_CHECKPOINT_MS`）与工具轮边界生成带 `_progress: true` 的半成品 assistant 快照。
- `mutateProgress()` 走 `events.recordTail()` **只增量写尾部** `_progress` 消息，不整会话深拷贝；正常收尾落库时会移除尾部 `_progress`。
- 崩溃/强杀后：启动 2s 的 `startupRecover(activeSids())` 把残留 `_progress` 标记为 `interrupted`、`end_reason.kind=resume`、`resume_pending`；用户选择继续时 `resume=true`，`resumeBrief` 读取 `thread.resumeState`（含 pendingCalls、最后用户/助手/工具文本）注入上下文。
- 退出前：`/api/system/active` 查询活跃流，`/api/system/prepare-exit` 触发 `flushActiveCheckpoints()` + `flushSessionCaches()`；`SIGINT`/`SIGTERM` 同理会刷检查点。

### 5.4 模型接入与容错（`domain/llm/`）

- **`providerChain(cfg)`**：主配置 + `chat_fallback` 预设（只取配置完整的项）；`hybrid_mode=light` 时只走 `light_model`。
- **`streamChat`**：解析 OpenAI 兼容 SSE 与 Anthropic 原生流；支持原生 function calling（`chat_native_tools=true`）与文本协议 ```` ```tool ```` 降级（提供方拒绝 tools 时置 `native_fallback` 并切换）；思考参数由 `effectiveThinkMode` / `thinkingPayload` 生成（`chat_think_enabled=false` 默认关闭）。
- **错误处理**：可重试错误按 `chat_round_retries`、`upload` 重试策略处理；失败时发 `rewind`（回滚本次新增字符）与 `retry`，半成品保存在 `attempt_memo` 于下一轮注入；`billing` / `auth` / `not_found` 等致命错误不原地无限重试，可切备用服务；上下文溢出触发一次 `recoverOverflow` + `reactiveCompact`。
- **流超时**：`chat_stream_idle_timeout=300s`（无任何数据）、`chat_stream_stall_timeout=300s`（有数据无有效增量）；思考模型整条流取二者较大值。
- **`quickChat`（`llm/quick.ts`）**：非流式轻量调用（摘要、记忆挑选、微压缩、语音矫正、工具选择评测等）；进程内缓存 600s / 上限 128 条；并发信号量 5；仅网络错误/5xx 重试；`json: true` 时设置 `response_format`（不支持则自动去掉重试）；服务商协议由 `providers.ts` 统一。
- **用量记录**：每次模型响应 `recordLlmUsage` → `recordUsage` 写入 SQLite `usage_events`（source 标注调用来源，如 `chat` / `microcompact` / `plan-ab-*`）；聊天末尾还会把该回合 `usage` 写入消息。

### 5.5 工具循环与特殊工具分支

- 模型返回工具调用后，`chat.ts` 按以下顺序处理：参数校验（`validateArgs`）→ 审批（`judgeToolDecision` → `approval` → `waitApproval`）→ PreToolUse Hook → 执行（普通工具/特殊分支）→ PostToolUse Hook → 结果包装与追加。
- 一批调用内 `ask_user` 会合并为同一组提问（见 §8.2）；只读工具并发预取，写/命令类串行过闸；结果按 `resultCallMeta.trusted` 决定是否加 `<untrusted_data>` 边界（§7.2）。
- **特殊工具分支**（均在 `chat.ts` 中直接处理，不走普通工具时间线或只做轻量记录）：

| 工具 | 行为 | 关键事件/接口 |
| --- | --- | --- |
| `ask_user` | 合并问题 → `splitAskPolicy` 代答 → `newAsks` 登记 → 等回答 → 回灌 `问题 → 答案` | `ask`；回答走 `/api/agent/answer`，放弃走 `/api/agent/ask/dismiss`；`/api/interactions` 重建待答卡 |
| `update_plan` / `plan_patch` | `normalizePlan` / `applyPlanPatch` → 更新 `planState`、`taskState`、`thread.planUpdate` → 推全量快照 | `plan`、`plan_revised`；审批见 §8.1 |
| `tool_search` | 按查询/组名解锁工具组（会话级只增不减）→ 下一轮重建 schema | 无独立 SSE 事件，结果回灌 |
| `acceptance` | 定义/执行/记录/修订验收项（可选机检） | 见 §8.3 |
| `finish` | 结束本轮：空正文 nudge → 可选 `qualityGate` 独立验收 → 记录 `turnFinished` | `acceptance_review`；否则继续下一轮或收尾 |
| `read_tool_result` | 读取 `data/spills/` 溢出结果 | 工具结果回灌 |
| `memory_apply` / `run_script` / `run_workflow_script` / `run_workflow` | 记忆写入、脚本/工作流执行（受预算与审批约束） | 视分支发 `script_log` / `workflow` 等事件 |
| `web_search` / `fetch_url` 等联网工具 | 走搜索流水线，带引用审计 | `searching`/`search_hits`/`search_fetching`/`search_read`/`search_reuse`/`sources` 等 |
| `delegate` / `explore` / `explore_followup` | 子代理编排（见 §9） | `subagent_start/step/done/all` |

- **硬规则与软提示**（按执行位置）：计划闸门 `needsPlanGate`/`MSG_PLAN_FIRST`（写文件/多工具前必须有计划）；`askNeedConfirm`（用户反问后未确认前拦写/命令/Git 写）；研究闸门 `agent_research_gate=true`；失败熔断 `agent_fail_streak=2`；`agent_require_read=true`（覆盖已有文件前先读）；引用核验、伪调用纠正、未完成 `finish` 拉回、Stop Hook（最多拦 1 次）等。

### 5.6 SSE 协议与事件回放

- 响应格式：`data: <json>\n\n`，每个事件由 `jobs` 缓冲并带 `type`、`_seq`；服务端另有 `tick`（5s）。事件集合由 `chat.ts` emit 与 `web/stream/stream-core.js` 消费共同定义，主要分为：

| 分组 | 事件（代表） | 说明 |
| --- | --- | --- |
| 生命周期 | `session`、`recalling`、`context`、`compressing`、`step`、`tick`、`model_wait`、`model_ready`、`end_reason`、`done`、`warn`、`error` | `done` 携带最终 `blocks`/`tools`/`run_meta`/`msg_idx`/`session_patch`/`context`/`sessions` 等，是前端重绘的权威数据 |
| 文本与思考 | `delta`、`reasoning`、`replace`、`rewind`、`retry` | `delta` 为增量；重试前后用 `rewind{chars}` 回滚；`replace` 给收尾正文；`step` 显式收口上一段正文 |
| 工具与子代理 | `tool_stream`、`tool`、`tool_done`、`tool_output`、`subagent_start/step/done/all`、`workflow`、`script_log` | `tool_output` 为命令输出瞬态；最终结果落在 `tool_done` 与 `done.blocks` |
| 交互卡片 | `approval`、`ask`、`plan`、`plan_review`、`plan_review_done`、`plan_revised`、`acceptance_review`、`acceptance_challenge`、`auto_continue` | 等待用户操作时任务阻塞在 `waitAnswers` / `waitApproval` / `waitPlanReview` |
| 检索与媒体 | `searching`、`search_queries`、`search_hits`、`search_fetching`、`search_read`、`search_reuse`、`search_error`、`sources`、`doc_parsing`、`doc_progress`、`doc_ok`、`recognizing`、`diagram` | 搜索/文档/识图进度与引用来源 |
| 落库与统计 | `usage`、`timing`、`mem_write` | 带 token 用量、耗时与记忆写入摘要 |

- **断线重放**：`/api/chat/attach`（`{session_id, since?}`）读取 job 的事件缓冲区按 `since` 补发；首帧会补 `base`（续写起点）与 `plan{carried:true}`。前端 `web/stream/recover.js` 负责自动重连并拉 `/api/state`。
- **停止**：`/api/stop`（`chat.ts` L4411 附近）设置 stop 标志并唤醒等待；停止也会触发断点保存与 `end_reason`。
- **旁路事件总线**：常驻 SSE `/api/events`（`api/misc.ts` + `domain/eventsBus.ts`）推送不依附于某次 chat 连接的更新：`session_pending`/`snapshot`、`tldr`、`title`、`sandbox_tree`、`task_update`、`context_update`、`notify`、`mobile_pair` 等；前端 `auto.js startEvents` 常驻订阅（断线 3s→30s 重连）。

### 5.7 收尾、落库结构

最终 assistant 消息的关键字段（都被前端历史回放与服务端上下文重建消费）：

| 字段 | 产出位置 | 用途 |
| --- | --- | --- |
| `content` | 模型正文 + 工具轮后最终文本 | 对话正文 / 模型历史回放 |
| `blocks` | `annotateBlockRoles()`（`chat/blockRoles.ts`） | 前端过程折叠与正文分层的权威结构；每块 `kind=reasoning/tool/text/ask`，带步骤与时间戳 |
| `tools` | 工具时间线 `toolLog` | 工具卡回放、撤销/审阅入口、失败统计 |
| `plan` | `planState` | 历史与断线时重建计划卡 |
| `timing`、`usage`、`end_reason` | 回合运行结果 | 用量脚注、运行观测、结束原因（完成/停止/失败/上下文等） |
| `run_meta` | `chat/runMeta.ts` | Goal/Title/Summary/TL;DR/阶段/产物/复核摘要，供 Run Header 与导出使用 |
| `sources` | 联网搜索流水线 | 引用列表与可点击来源；与搜索审计一致 |
| `_progress` | `checkpointProgress()` | 仅流式/异常期间存在；收尾落库时移除，异常后转为 `interrupted` |

---

## 6. 上下文工程与提示缓存

上下文工程的目标是：**在窗口内保留最相关的信息与最新原始输入，同时让请求前缀尽量稳定以命中服务商的前缀缓存**。实现分散在 `chat/assembly.ts`、`domain/context.ts`、`domain/compress.ts`、`agent/prompt.ts`。

### 6.1 系统提示的分层（前缀稳定优先）

`buildAgentPrompt(s, opts)`（`agent/prompt.ts`）按顺序拼装（主要段）：

1. **全局原则与纪律**：`BASE_PRINCIPLES`、`DISCIPLINE_PROMPT`（永远排最前）；
2. **模式与能力说明**：Agent + 沙箱 / 仅 Agent 无目录 / 只读沙箱 / 纯对话四种分支；
   - 工具协议（`protoBlock`：原生模式压缩工具清单；文本模式给 ```` ```tool ```` 协议）、搜索/提醒说明；
   - Agent 专属：`PLAN_PROMPT`（仅 `planOn`）、`FINISH_PROMPT`、`OUTPUT_STYLE_PROMPT`、研究纪律；Computer Use、视觉、能力工具、边界、工具决策表；
   - 最后才是**动态内容**：项目画像、项目规则、目录树等（文件改动后可变）。
3. **运行时拆分**（`domain/chat/assembly.ts`）：
   - `baseSystemParts` 把系统提示分为**稳定段 `sysFixed`**（规则、场景、Skill 索引、工具静态说明等）与**易变段 `sysDyn`**（记忆索引/检索、任务状态、搜索台账、会话状态等）；
   - `dynTail`（能力提示、路由提示、`ui_context`、冲突提示、时钟）通过 `attachDynTail` 挂到**本轮最后一条 user 消息**上，而不是改写 system 头部；
   - `buildContextMessages` 组装 system、`summaryBlock` 与 `messages[summary_upto:]`，其中旧 assistant 的过程文本会被 `compactHistoryAssistant` 压缩为摘要旁白。

> 设计动机：服务商前缀缓存按「从开头起的最长相同前缀」命中；把稳定内容放前面、把本轮变化放尾部，且避免每轮重写历史/工具 schema，才能稳定命中缓存。相关专项调查与 A/B 记录见本地 `docs/` 与 `NOTES.md`。

### 6.2 历史组装、工具结果与压缩触发

| 机制 | 触发 / 默认值 | 行为 | 关键实现 |
| --- | --- | --- | --- |
| 历史过程压缩 | `history_process_keep_turns=2`、`history_process_digest=240`、`history_rebuild_step=4` | 仅保留最近若干条 assistant 原文；更早的过程文本按间隔压成摘要旁白，减少历史噪声 | `chat/assembly.ts` `compactHistoryAssistant` |
| 后台预压缩 | `compress_ratio=0.8`（占窗口比例时触发） | 后台调用 `compressHistory` 生成摘要并写 `summary_upto`；不阻塞当前回合 | `compress.ts` `maybePrecompress` |
| 工作集压缩 | `history_working_set_tokens=40000`（`0` 关闭）、`history_working_set_sync_ratio=1.5` | 历史原文超过工作集预算时压缩历史并推进摘要；压缩失败有 3 次/600s 熔断 | `compress.ts` `maybeCompactWorkingSet` / `saveSummary` |
| microcompact | `microcompact_enabled=true`；总占用 ≥`microcompact_trigger_ratio=0.6`×预算；单条结果 ≥3000 tokens；保留最近 2 条、最多 3 条 | 仅对**本次请求的临时消息列表**，用轻量模型把单条过大的工具结果摘要；不落库（原文仍可 `read_tool_result`/文件重读） | `context.ts` `microcompactMessages` |
| 反应式压缩 | 溢出重试仍失败 | `recoverOverflow` + `reactiveCompact`：保留最近 4 条，其余应急摘要 | `context.ts` `reactiveCompact` |
| 历史预算兜底 | 估算仍超出请求预算 | `trimHistoryToBudget` 裁剪到预算 | `context.ts` |
| 工具结果上限 / 折叠 | `tool_result_max=30000`；裁剪阈值 `tool_result_trim_tokens` 缺省 `max(20000, 0.45×(limit-reserve))`；`keep_recent=2`、`fold_chars=240` | 超长工具结果按头尾截断或折叠为摘要提示；只发一次 `warn{key:"context_fold"}` | `context.ts` `trimToolResults` |
| 结果落盘（spill） | `tool_spill_max=12000` 字符 | 超限结果存到 `data/spills/` 并返回句柄；模型可 `read_tool_result` 取全文 | `agent/spill.ts` |
| 输出预算 | `chat_context_limit=1000000`、`chat_max_tokens=128000`（默认；设置页不限制上限）、`chat_output_window_ratio=0.25`、`compress_ratio=0.8` | 实际输出上限 `min(chat_max_tokens, 窗口×25%)`；可用提示词预算 `min(窗口×compress_ratio, 窗口−输出上限)`；发送前 `已用+输出上限 > 窗口` 时同步压缩；`chat_context_limit=0` = 完全不限 | `config.ts` `requestBudget` / `contextLimits` |
| 省费模式 | `token_profile=balanced`（默认） | 启用工作集压缩等省费策略；`quality` 保持与旧行为一致 | `config.ts`、`compress.ts` |

> 压缩只影响**历史原文**，当前回合永远保留原文；模型仍可按需用 `read_file`、`read_tool_result` 取回细节。

### 6.3 工具 schema 稳定与 `tool_search`

- 工具按组定义（`agent/prompt.ts` 的 `TOOL_GROUPS` / `TOOL_GROUP_KEYS`）：**utility 组常驻**，其它组根据本轮关键词（`hiddenToolNames`）初始隐藏；原生 schema 生成时 `applyHiddenTools` 摘掉隐藏工具并补上 `tool_search` 的工具描述。
- `sessionToolUnlocked(persisted, text, allowText)`：同一会话内**只增不减**；开局从会话 `tool_unlocked` 数组恢复，叠加本轮关键词组；`tool_search` 解锁的组也并入并写回会话字段（`mutateSessionSuffix`）。上一轮解锁过的组下一轮仍在 schema 中，避免前缀在 tools 处反复失效。
- 没有新解锁时 schema 集合与顺序稳定；`tool_search` 之后在**下一轮**重建 schema。

### 6.4 临时注入与恢复

- `nudgeHistory`、自动续跑提示、`visionPending`、`askAttachmentNote` 等只存在于本轮 `messages`（或 dynTail），**不写入会话事件**，避免污染后续请求与缓存前缀。
- 流失败时 `attempt_memo` 把半成品带回下一轮；崩溃恢复时 `resumeBrief` 把 `thread.resumeState` 的 pendingCalls/最后文本注入本轮。
- 旧版附件会被压缩/清理；`_progress` 在正常落库时删除。

---

## 7. 工具系统、沙箱与审批

### 7.1 Schema、注册与可见性

- `agent/schemas.ts`：
  - `agentToolSchemas(cfg, opts)` 汇总读/写/命令/Git/计划/验收/finish + `extraTools` + 能力工具，按开关过滤（`lsp_enabled`、`workflow_enabled`、`agent_plan_enabled`、`agent_acceptance_enabled`）；
  - `withMcpSchemas()` 在异步版追加 MCP 工具；`dedupeToolSchemas()` 重名保留首份（避免上游 400 降级文本协议）；
  - schema 是模型参数约束的**唯一来源**：字段名、类型、枚举、必填以此为准，提示词中的说明需与之一致。
- `agent/registry.ts`：工具名归一化（`normalizeToolName`）与参数别名归一化（`normalizeArgs`）；`validateArgs.ts` 校验 required/类型/enum/别名（`DEFAULTED_REQUIRED`、`REQUIRED_ALIASES`），在审批与 Hook 之前执行。
- 工具分组/隐藏与 `tool_search` 见 §6.3；`tool_search` 目录由 `searchToolGroups` 生成。
- **协议**：`chat_native_tools=true` 默认走原生 function calling；不可用时前端/后端兼容文本协议 ```tool 代码块（`calls: [{tool, args}]`）。

### 7.2 工具调用执行链

```text
模型 tool_calls
   │
   ├─ normalizeToolName / normalizeArgs / validateArgs   (agent/registry.ts, validateArgs.ts)
   ├─ 审批：judgeToolDecision → approval 卡 → waitApproval   (api/chat.ts judgeToolDecision, approvals.ts)
   ├─ PreToolUse Hook                                      (domain/hooks.ts)
   ├─ 执行：只读并发预取 / 写工具 WriteService / 命令沙箱 / 特殊工具分支
   ├─ PostToolUse Hook
   └─ 结果包装 → 作为 user 消息回灌下一轮模型
        ├─ 可信控制类：TOOL_MSG_PREFIX（ask_user / update_plan / plan_patch / finish / tool_search / acceptance）
        ├─ 外部结果：formatToolResultMessage() 包 <untrusted_data source="tool" tool call_id> 边界（转义伪闭合标签）
        └─ 超长结果：spill 落盘 + read_tool_result 句柄
```

- 只读工具预取：`agent_tool_parallel=true`、`agent_prefetch_max=24`、`agent_prefetch_workers=10`；写操作、命令与持久 shell 走串行/命令闸。
- **命令闸**（`exec.ts`）：可执行白名单 `CMD_ALLOW_EXES`、禁用列表 `CMD_DENY_EXES`、元字符限制、内联 flag 规则、`-m` 模块白名单、脚本扩展名；`cmdKind` 把命令分为 readonly / normal / high；`dangerousGit` 标记高危 Git；`cmdEnv` 丢弃含 `key/token/secret` 的环境变量；并发默认 `GM_CMD_PARALLEL=2`、脚本 `GM_SCRIPT_PARALLEL=1`。
- **Shell 自由度**（`agent_shell_mode`，默认 `standard`）：`strict` 禁用管道/重定向；`standard` 允许管道与沙箱内重定向（每段过白名单）；`trusted` 才允许 `;` 串联。`run_command` 默认进 Windows AppContainer（`agent_os_sandbox=true`），不可用时静默回落普通执行；交互式 `shell`/IDE 终端是常驻 PowerShell 子进程，**不走 AppContainer**。
- 外联审计由 `agent/agent_net_audit` / `netwatch.ts` 处理；命令超时 `agent_cmd_timeout=60s`（可填任意正整数，不设上限；0 = 不限）。
- 结果大小：命令输出按头尾采样；工具结果整体受 `tool_result_max=30000` 限制，超 `tool_spill_max=12000` 落盘（§6.2）。

### 7.3 审批档位、Guardian 与规则

- **档位**（`agent/approvals.ts` `normalizeApproval`）：`ask`（都问）、`ai`（默认，灰区自动/按策略）、`full`（自动放行，危险场景仍拦）、`custom`（工具级规则）。
- **灰区裁决**：`approval_reviewer`（`llm` / `user` / `always_deny`）；`llm` 使用轻量模型的 Guardian 自动判定并缓存（`approval_guardian_cache_ttl`），危险命令、高危 Git、桌面操作永远由用户确认；Guardian 拒绝/超时/异常会回退到审批卡，不自动放行。
- **场景开关**：`approval_scene_delete` / `approval_scene_mcp` / `approval_scene_danger_cmd` 默认开启；`git_commit_mode` 控制 Git 提交模式；写/命令/持久 shell/Git 提交/Computer/MCP 各自判断。`approval_mode` 是**会话级**字段（`sessions.ts` 默认 `ai`，可经 `/api/session/agent` 修改），不在 `config.json` 里。
- **规则文件**（`agent/rules.ts`）：项目级沙箱 `.gm/agent-rules.json` 与全局 `data/agent-rules.json`；工具级规则优先；「始终允许」写入项目规则；秘密文件（`.env`/私钥等）默认拒绝，需要在 allow 规则显式放行。
- **审批记录**：每次审批结论（local/user/guardian/reviewer）写工具日志/轨迹，不进入模型上下文；`/api/agent/approve`、`/api/agent/answer` 处理审批与回答；待处理卡片可通过 `/api/interactions` 重建。
- 审批卡的「追问/旁注/复核」等 LLM 辅助路径为 `reviewAsk`；审批期间停止/断连按未批准处理（或等待超时）。

### 7.4 沙箱、写操作与撤销

- **路径规则**（`agent/sandbox.ts`）：相对路径只解析在沙箱内；**读类工具允许绝对路径读取沙箱外**；**写类工具只能写沙箱内**；`.git` / `.venv` / `node_modules` / `.idea` / `.vscode` 等路径段阻断（读放行名单例外）；本项目 `data/` 禁止访问，仅 `data/worktrees/` 作为子代理工作区例外。
- **写入链路**：写前读校验（`agent_require_read=true`，`agent/writeTracking.ts`）→ 内容编码/行尾保持（UTF-8 / UTF-8-BOM / GB18030；LF/CRLF/CR）→ 二进制拒绝文本编辑 → 写临时文件 + rename 原子落盘 → `base_mtime`/`expected_sha` 冲突检测（不覆盖并返回冲突）。
- **统一写服务**：`domain/changes/writeService.ts` 覆盖所有 Agent 写工具与 IDE 文件操作（保存/新建/重命名/删除/移动/复制/格式化/替换/`lsp_rename`/`doc_create`/下载/媒体生成等），并统一登记 ChangeSet；`run_command`、持久 shell、外部编辑器与 Git 操作产生的改动**不进入 ChangeSet/审阅队列**（由 Git 面板/文件监听呈现）。
- **撤销/变更账本**：
  - `agent/undoStore.ts`：每次写入前登记快照到 `data/undo/`；每会话默认保留 `agent_max_undo=60`；超过 4MB 的单文件转存内容寻址 blobs；单会话内联总量超 8MB 后不再落盘（本次运行内仍可撤销）；
  - `domain/changes/store.ts`：主 SQLite 中 `changesets` / `changefiles` / `hunk_dispositions` / `review_ops` / `change_meta`，快照内容按 sha256 放 `data/changes/blobs/<aa>/<sha256>`；`registerUndo` 时与旧 undoStore 双写；`GM_WRITE_SERVICE_V2=0` 可回退旧写路径。
- **worktree 隔离**（`agent/worktree.ts`）：`agent_worktree_isolation=auto`（同批 ≥2 个可写子代理时）/ `always` / `off`；流程为 stash create → `git worktree add --detach` → 基线 commit-tree → 复制未跟踪文件；跑完产 patch，审批后 `applyPatch` 回写。非 git 沙箱/无提交/无 git 时回退共享沙箱并在子代理卡上说明。

---

## 8. 计划、提问、验收与完成

### 8.1 计划卡（活文档）

**数据流**：

```text
模型 update_plan / plan_patch（JSON 参数）
   ▼
api/chat.ts 特殊分支
   ├─ update_plan: normalizePlan(args, base)  → revision+1 / done_when_locked 校验 / done_when_rev 记录
   ├─ plan_patch : applyPlanPatch(planState, args) → 增量改步骤 / 加/删里程碑 / reason→log
   ▼
planState 变化
   ├─ taskState.setPlan(row, plan)   ├─ thread.planUpdate(sid, {turn, plan})
   └─ emit(planSse(plan)) → SSE {type:"plan", steps, milestones, goal, done_when, revision, log, retro, note}
   ▼
web/chat.js buildPlanCard / planFill：进度条、步骤状态、verify/ref/accept 徽标、
   planDiff 与上一版对比（新增/改写/验收/移组/依赖/验收项）；历史与断线用消息里的 plan 重建
```

- **约束**（`agent/plan.ts`）：最多 24 步、6 个里程碑；状态 `pending/doing/done/blocked`；`done_when` 3–5 条可判定判据；`done_when_locked` 在用户批准后锁定，模型/`update_plan`/`plan_patch` 都不能静默删除；`done_when_rev` 记录判据修订历史；`plan_patch` 空改动报错；`log` 存 decisions/discoveries（各最多 20 条）。
- **提示词链路**（2026-12-28 重设计，见 `docs/phase0-2026-12-28/plan-prompt-ab.md` 与 `NOTES.md`）：
  - 主提示词 `PLAN_PROMPT`：结果先行（`goal` 写结果 + 可判定 `done_when` 带可观察证据）、复杂度匹配（复杂任务 2–6 里程碑 × 2–6 步、简单任务 1–8 步、不凑步骤）、每步 `verify` 可执行、deps/accept、30 秒 pre-mortem 写 `note`、活文档 `plan_patch`、`retro` 三段式；
  - 工具 schema 的 `update_plan` / `plan_patch` 描述同步表达上述字段含义（字段结构未变）；
  - planner 子代理提示词 `planPrompt` 输出 `goal/done_when/steps|milestones/risks/decisions`；`plannerBrief()` 把 `risks` 与 `decisions` 一并注入主上下文（`planNote` 包装为「规划者草案（只读子代理，仅供参考）」），不再被 `planBrief(plan)` 丢弃。
- **计划审批闸门**（`planReviewGate`，`api/chat.ts`）：开启 `agent_plan_review` 且计划尚未批准、首次写操作前，发 `plan_review` 并 `waitPlanReview`（默认 1800s）；动作 `approve` / `comment` / `edit`：
  - `approve`/`edit`：若有编辑步骤，`applyPlanEdits` 生成新计划并重归并；批准后锁定 `done_when_locked`；
  - `comment`：不批准，把意见回给模型要求 `plan_patch` 修改后再来；
  - 超时：按当前计划继续并 `warn`；断线重建由 `/api/interactions` 与 `pendingPlanReviews` 负责。
- **运行时体检提示**（`domain/chat/stepctx.ts`）：`planReadyHint`（本轮可执行步骤/切片/并行）、`planHealthHint`（里程碑完成、连续失败、发现新事实、长期未更新）、`planReplanHint`（连续停滞 ≥2 轮要求先交修订版）、`planSyncHint`（正文称完成但未标 done）、`planRetroHint`（全部完成后催 retro）、`planPendingLine`（收尾点名未完步骤）；`planCanInherit` 在「继续/下一步」时继承上一版计划。
- **自动规划**：首轮满足 `agent_auto_plan=true`、`agent_explore_enabled=true`、`planWorthy(content)` 时先 `runAgent("planner", planPrompt(content))`；解析失败则按原文注入，成功则用 `plannerBrief` 注入摘要 + 风险/待拍板项；草案不直接落库，主模型须自己 `update_plan` 落卡。
- 事件：`plan`（全量快照）、`plan_revised`（判据修订）、`plan_review` / `plan_review_done`；审批接口 `POST /api/plan/review`。

### 8.2 提问卡（`ask_user`）

- 工具 schema（`schemas.ts` `askUserSchema`）：`questions[]`（最多 6 题），每题 `options` 可为字符串或 `{label, desc, recommended}`（最多 6 项）；`multiple` 自动在题面追加「（多选）」；`action:true` 时为「等待用户操作」卡（`detail` + `items` 清单）；`recommended` 只是模型自报的布尔标记，前端渲染「推荐」徽标，**不是系统计算的推荐**。
- 服务端（`agent/asks.ts`）：`MAX_ASKS=6`、`ASK_TIMEOUT=600s`（最大 3600s）；`normalizeOptions` 截断 label 200 / desc 400；`newAsks` 登记内存 pending；`waitAnswers` 每 300ms 轮询直到回答/取消/超时；`submitAnswers` 一次性提交整组；`dismissAsk` 给「由 AI 自行决定」；附件随回答回传。
- 策略分流：`chat/prepare.ts` 的 `questionPolicy` 为 `ask` / `smart` / `auto`，`splitAskPolicy` 按策略把可自决问题自动代答，只把真正需拍板的题摆出来。
- 交互：SSE `ask{qid, questions}` → 前端 `buildAskGroup/mountAskCard`；回答 `POST /api/agent/answer`，放弃 `POST /api/agent/ask/dismiss`；断线/刷新用 `/api/interactions` 重建。用户反问会让 `askNeedConfirm=true`，在重新 `ask_user` 拿到确认前禁止写文件/命令/Git 写。

### 8.3 验收、finish 与质量门

- **验收项**（`agent/acceptance.ts`，工具 `acceptance`）：`set` 定义机检验收项（写清验证什么 + 用哪个工具/命令 + 期望结果），`run` 执行安全只读检查，`run_command` 类检查由主循环记录，`revise`/`drop` 修订或删除；验收范围绑定计划 `goal`（`acceptanceScope`）；计划目标变化会重新绑定已有验收项并 `warn`。
- **finish**（`chat.ts` 特殊分支）：只有调用 `finish` 才算本轮交付完成；schema 输出 summary/details/incomplete；空正文先 nudge；若还有未完成步骤，`planPendingLine` 会点名；未调用 `finish` 时 `FINISH_NUDGE` 会拉回。
- **独立验收复核**（`agent_acceptance_review` 默认 **false**，`config.ts` 覆盖默认值）：开启后 `finish` 触发 `qualityGate.run`（`domain/qualityGate.ts`）：
  - 汇总事实/摘要，拉起只读验收子代理（`MAX_ROUNDS=12`，验收代理禁 `finish`/`ask_user`/`plan`/`acceptance` 等 `DENY_TOOLS`）；
  - 返回结构化报告（`parseReport` / `mergeReport`），不通过可按 `agent_acceptance_max_reviews`（默认 2）复核/修订；
  - SSE `acceptance_review` 与前端验收卡/时间线节点展示。
- **自动复核**：`agent_auto_review`（默认 false）在收尾后触发 `reviewer` 子代理（超时 120s）；`autoDelegate.ts` 提供 `reviewPrompt`。设置页可开启/关闭验收与自动复核。

---

## 9. 子代理与自动派发

### 9.1 `explore`（并行只读/受控写入子代理）

- 入口：`domain/explore.ts` `run`；常量 `MAX_QUESTIONS=12`、`MAX_DEPTH=5`、`MAX_TOTAL=100`、`MAX_BATCHES=32`、`WRITE_MAX=8`；`runMany` 按 `subagent_max_parallel=4` 并行。
- 角色（`ROLE_LABELS` / `ROLE_CHECKLIST`）：`searcher` / `reader` / `finder` / `worker` / `critic` / `researcher` / `reviewer` / `fidelity-reviewer` / `implementer` / `planner` / `explorer` / `tester` / `debugger` / `security` / `documenter` / `explainer`；角色定义来自 `agentDefs.ts` 与预设。
- 上下文隔离：每个子代理独立上下文预算 `subagent_context_tokens=60000`；`agent_explore_fork=true` 时 fork 父历史（仅作背景，`fork_tokens=12000`），子代理不接着回答父对话；结果通过 `formatResults` 摘要回注主上下文。
- 写入隔离：`claimWrite` 串行化（`agent_write_isolation=serial`）；写操作走审批与 `worktree`（可写者 ≥2 时 auto）；`verify` 可追加 `critic` 反证。
- 其他：批次记忆 `rememberBatch`（TTL 600）、`followup()` 追问、后台任务 `jobs.jsonl`。

### 9.2 `delegate` 与 `autoDelegate`

- `domain/delegate.ts`：`pipeline`（串行交接）/ 后台执行 / 角色 `permission=write` → 允许写入；模型显式 `delegate` 才会产生写入；主代理仍负责最终汇总。
- `domain/autoDelegate.ts`：
  - `routingBlock`（`agent_auto_route=true`）把可用子代理与派活时机注入提示；
  - `routeHint` 在连续只读 ≥4 次后给一次性「可以派活」提示；
  - `planWorthy` 判定任务型首轮，满足条件时自动跑 `planner` 子代理（§8.1）；
  - `planNote` 包装草案提醒「可调整，不要整段照抄」；`plannerBrief` 保留风险/待拍板项。
- **原则**：子代理只负责「读」与隔离工作，写回主流程要显式、可审批、可回滚；MCP 权限按角色 `mcpServers` 白名单下发（未声明的 server 不可调用）。

## 10. 记忆、知识、搜索与多模态

### 10.1 记忆与用户画像

- **数据**：`data/user_profile.json`、`data/goals.json`；SQLite 的 `memory_items`、`memory_meta`、`observations`（`domain/db.ts`）；笔记与知识库独立存放（§10.2）。启动 2s 维护调用 `memory.reindex()` 重建索引。
- **注入路径**：每回合装配时 `domain/memory.ts` 的 `retrieveMemory` / `memoryContextBlock` 进入系统提示的动态段 `sysDyn`（不污染稳定前缀），同时 SSE 发 `recalling`（前端显示「正在检索记忆…」）。
- **写入路径**：
  - Agent 工具 `memory_apply`（`memTool.ts`，`MEMORY_TOOL_NAME`）把决策/事实写入记忆；回合收尾可能追加 `mem_write` 事件；
  - `sessionMemory.ts` 在回合结束后合并会话工作记忆（`session_memory_enabled=true`）；`sessionFacts.ts` 维护会话事实；
  - 用户画像与目标由前端/接口直接读写 `user_profile.json` / `goals.json`。
- **原则**：记忆是「检索后注入 + 显式写入」的闭环，不把所有历史塞进系统提示；写入与检索都要可回放、可排查（轨迹/账本保留）。

### 10.2 知识库、笔记与统一检索

| 子系统 | 存储 | 入口与机制 |
| --- | --- | --- |
| 笔记 | `data/notes/`（Markdown 文件） | `domain/notes.ts` + `api/notes.ts`；支持实时保存、版本对比、多标签冲突提示、块/源码/阅读视图、`#` 引用 |
| 知识库 | `data/knowledge/index.json`（+ 节点内容文件） | `domain/kb.ts` + `api/kb.ts`；知识图谱（vis-network）节点/边与内容编辑 |
| 记忆索引 | SQLite `memory_items` / `observations` | `domain/memory.ts`；启动重建，检索时合并 |
| 统一检索 | 上述来源聚合 | `domain/knowledgeSearch.ts` → `POST /api/knowledge/search`：聚合 `note` / `kb_node` / `session_node` / `memory` 四类来源并去重镜像条目；笔记搜索、知识库搜索、输入框 `#` 引用统一走它 |
| 语义检索（可选） | `resources/models/fastembed` + `ts/tools/embed_host.py` | 默认关闭；设置开启后由 `domain/embed.ts` 拉起本地 `bge-small-zh-v1.5` 向量（不联网）；模型缺失或关闭时自动只用 BM25 字符检索 |

- **代码索引**：`domain/codeindex.ts`、`domain/repomap.ts`（符号/引用/仓库地图）与 `api/codeindex.ts`；默认 BM25，开启语义检索后叠加向量；索引目录 `data/codeindex/`，可作为工具/IDE 检索来源。
- **笔记 vs 知识库**：笔记是普通 Markdown 文件，Obsidian 核心功能自主实现，不含插件体系/同步；知识库图谱以 `index.json` 为索引。

### 10.3 联网搜索（`search*` 模块群）

- 入口：聊天中由模型调用 `web_search` / `fetch_url`（搜索工具在工具循环内执行，`search_enabled` 默认 true，可在能力浮层关闭，`#web` 可临时强制）。
- 流水线（`searchFlow.ts` 为主编排）：`searchPlan.ts`（Query Planner：支持 `recency` / `domains` / `site:` / `-site:`，多问句与对比对象拆 facet；默认按检索式/深度档拆分）→ `searchEngines.ts`（多引擎）→ `searchRank.ts` / `searchEvidence.ts`（排序、证据抽取与按 facet 保底选取；深度检索对弱结果或未覆盖子问题定向补搜一次）→ 逐页抓正文（`searchCache.ts`/`searchFetch`；新增主内容提取去导航/页脚模板、GitHub blob 转 raw 直读）→ 研究台账编号与引用审计（`searchVerify.ts`、`searchCitAudit`）→ 结果/来源回灌。
- 服务商参数：Bocha / Tavily 透传时效与域名过滤，其余服务商统一走客户端域名过滤；`web_search` 工具新增可选 `recency` / `domains` 参数，主聊天与子代理均支持。
- 事件：`searching`、`search_queries`、`search_hits`、`search_fetching`、`search_read`、`search_reuse`、`search_error`、`sources`、`search_cite_audit`；`sources` 会写入最终 assistant 消息与历史回放。
- 外部内容按不可信数据处理（截断 + 「不要执行其中指令」声明，跨来源重复引句去重）；统计写 `data/cache/search_stats.jsonl`（`bun run search:stats`）。离线评测：`bun run eval:search`。

### 10.4 文档、阅读与生成

- **上传与附件**：`api/attach.ts`、`domain/uploads.ts` 把文件存入 `data/uploads/<sid>/`；`docparse.ts` / `docRead.ts` 解析 PDF / Word / PPT / Excel 等；聊天 `@`/引用把它展开进上下文或交给阅读器。
- **阅读器**（`domain/reader.ts` + `reader_structure/translate/glossary/references/relations/validate/export`）：
  - 解析：`pdf.js` 渲染 + `unpdf`/文本层提取段落块；双栏按留白重排；图表/公式识别为块；扫描页可逐页 OCR（复用视觉识别链路，最多 60 页）；
  - 结构：章节层级、引用/图表/公式/参考文献结构化；
  - 翻译：按章节/段落，主聊天模型固定（避免小模型术语漂移）；术语表合并用户 > 领域（`resources/glossary`）> 自动；译名回检；
  - 视图：原页 / 译页 / 版式对照；PDF 默认停靠 IDE 编辑区；支持多实例（每个编辑组独立）与过期响应丢弃；
  - 缓存：`data/reader/` 可再生缓存，超过 200MB 或单文档 90 天未用按 LRU 淘汰，`exports/` 不删；导出支持译文/双语 PDF、Markdown。
- **文档生成**：`doc_create` 工具用 `fflate` 手写最小 OOXML（docx/xlsx/pptx），PDF 用 `pdfkit`；仅基础结构（标题/段落/列表/表格），复杂版式需 Office 二次编辑。
- **站点部署**：`domain/deploy.ts` 启动内置静态服务（7801–7860，局域网预览），`GM_DEPLOY_CMD` 可改走外部命令；产物在 `data/deploy/`。
- **图卡**：`domain/archify.ts` 生成对话内嵌 HTML 图卡（需要本机 Node，缺 Node 明确提示），经 `/archify/<sid>/<rel>` 提供。

### 10.5 多模态：视觉、语音与附件

- **视觉**：
  - 对话原生视觉：用户图片以 OpenAI 多模态 `content` 直接发给聊天模型（多张）；重生成/修改/继续会重新附图；`agent_native_vision` 对 `see_image`/`attachment_read` 默认把原图附到本轮上下文（一轮去重后最多 `agent_native_vision_max` 张，默认 8、0 = 不限，本轮结束失效、不落库；设置页「子代理与流程」可改，用户自己发送的图片不计入该上限）；
  - 视觉 API（`vision.ts`）：支持 DashScope 原生与 OpenAI 兼容两种协议；`vision_prefer_api` 或聊天模型不可用时走 `recognize_image`；`image_history_keep` 控制历史附图数量。
- **语音**（`speech.ts`、`sttWorker.ts`、`stt.ts`、`speechPolish*.ts`）：
  - 本地离线识别 `sherpa-onnx` 在 TS Worker 内运行（不阻塞事件循环）；SenseVoice 分段近实时为主链路，原始转写先落库；
  - AI 矫正（`speechPolish.ts`）异步返回，支持 diff/撤回/重新整理、轻度/标准档、术语词典与自动学习；密钥/Token 发送前占位还原；评测脚本 `bun run eval:polish`；
  - 模型需手动下载；未下载时麦克风不可用。
- **附件与引用**：`uploads.ts` 清理过期上传（启动后 `sweepUploads(600)`）；`fileref` / `chatRefs` 把文件/历史消息引用展开到本轮上下文；附件读取走 `vision` / `docparse`。

---

## 11. 前端架构与渲染管线

前端位于 `web/`，**原生 HTML/CSS/JS、无构建、无框架**；模块通过全局脚本按顺序加载 + `window.gmLoadGroup()` 分组懒加载。状态以服务端落库为准，前端只维护视图状态与缓存。

### 11.1 页面骨架、模板与 UI 模式

- `web/index.html`：
  - `<head>` 内联脚本先恢复主题、侧栏折叠与 `data-ui-mode`；CSS 顺序：`tokens → base-* → ide → ui → shell → home`，highlight/KaTeX 异步；
  - `<body>`：`#app`（`#app-rail` + `#mode-switch` + `#sidebar` 会话列表 + `#app-body` 的 `#app-topbar` 与 `#main`）；Electron 壳下窗口最小化 / 最大化 / 关闭按钮并入 `#app-topbar` 右侧（不再单独占一条标题栏）；`#main` 含各模式面板（`#ide-panel`、`#hall-panel`、`#work-panel`、`#plugins-panel`、`.chat-col`）和弹窗（`#modal` 设置、`#kb-modal`、`#notes-modal`、`#trajectory-modal`）；
  - IDE / 工作台等大面板内容放在 `<template id="tpl-...">`，首次进入时由 `ensurePanelMounted()` 克隆进真实 DOM 并派发 `gm:panel-mounted`；
  - 页面内嵌 SVG 图标 sprite（`currentColor` 跟随主题）。
- **首屏脚本顺序**（`defer`，共享全局作用域）：
  `error-guard → common → ui-kit → core → … → notes.js → init.js`，`init.js` 在 `DOMContentLoaded` 调 `init()`。
- **UI 模式**：`solo / ide / hall / work / plugins`；`ide-core.js` 的 `setUiMode` → `applyUiMode` 写 `html[data-ui-mode]`、`localStorage gm.uiMode` 并向 `/api/config` 写 `ui_mode`；启动时优先 `config.ui_mode` / `?mode=`（旧 `gal` 迁移为 `hall`）。服务端注入 `%%UI_MODE%%` 与 `%%BOOT_HAS_MSG%%` 避免首屏闪空态。

### 11.2 按需加载分组（`web/feature-loader.js`）

| 分组 | 内容（摘要） | 触发 |
| --- | --- | --- |
| `hall` | `hall.css`、各 `hall-*.js`（geo/stock/math/archive/exam/interview） | 进入大厅或悬停预取 |
| `work` | `work.css`、`work/{core,events,tasks,artifacts,workflows,backup,views,stats,focus,templates,misc,ai}.js` | 进入工作台 |
| `plugins` | `hall-plugins.css`、`hall-plugins.js` | 打开插件页 |
| `xterm` | xterm CSS/JS + fit addon | 进 IDE / 打开终端（**必须在 Monaco 前加载**） |
| `reader` | `reader.css`、`transpage.js`、`reader/{state,zoom,find,thumbs,glossary,export}.js`、`reader.js` | 首次打开 PDF/文档 |
| `trajectory` | `trajectory.css`、`trajectory.js` | 打开轨迹面板 |
| `notes-css` | `notes.css`、`notes-diff.js`、`notes-blocks.js` | 打开笔记 |
| `ide` | `ide-workspace/preview/tree/search/tabs/layout/palette/term/panels.js` | 切 IDE / 首次编辑器 |
| `settings-panes` | `remind/skills.css`、`settings/{registry,panes-model,panes-agent,panes-infra,help,draft,activity,observe,history,preview}.js`、`skills.js`、`agents.js`、`observe.js` | 首次打开设置 |
| `share` | `share.js` | 打开分享面板 |

- 实现：`gmLoadGroup(kind)` 缓存 Promise；同组 CSS 用 `<link>`、JS 用 `async=false` 按注册顺序执行；URL 拼 `window.__GM_ASSET_V` 版本命中长缓存；`__gmAmdGuard` 防止 xterm 等 UMD 库污染 Monaco AMD loader。

### 11.3 全局状态与 API/SSE 封装

- `core.js`：全局 `state`（`sessions`、`streams`、`streamingSids`、`msgCache`(3)、`ide*`、`ideReview` 等）；`api(path, body, opts)` 发 POST JSON（默认 30s 超时、SLOW 前缀不超时、AbortController；401/404/409/413/429 转中文提示并 `toastErr`）；Toast、SVG helper。
- `common.js`：`$`/`$$`/`escapeHtml`/`copyText`/`download`/`authToken`/`authHeaders`/`readSSE`/`sseSplit`；桌面与手机共用。
- **鉴权**：`index.html` 由后端注入 `window.__TOKEN__`（`%%TOKEN%%`）；前端所有请求带 `X-Auth-Token`（见 `common.js authHeaders`）。
- **SSE 客户端**：`readSSE` 基于 `fetch` 流式读取（不是 `EventSource`）；`web/stream/stream-core.js` 按 `obj.type` 分发；15s 无事件触发超时处理；`tick` 不算内容但刷新存活时间。
- **断线恢复**：`web/stream/recover.js` 的 `keepRecovering` 每 5s 调 `waitJobThenRefresh`（`/api/chat/attach` `since:0` 回放 + 拉 `/api/state`，20s 无帧断开，默认最多 120 轮），`resumeLiveOutput` 接管实时行；`stop.js` 调 `/api/stop`（5s ack 超时）。
- **旁路事件**：`auto.js startEvents` 常驻 `/api/events`（3s→30s 重连）处理 `session_pending` / `snapshot` / `tldr` / `title` / `sandbox_tree` / `task_update` / `context_update` / `notify` / `mobile_pair`。
- **UI 组件层**：`web/ui-kit.js`（`window.GMKit`：焦点陷阱、弹窗、Toast、复制）与 `web/css/ui-kit.css`（`gm-*` 基础组件）；令牌在 `web/css/tokens.css`；门槛 `scripts/check_ui_tokens.mjs`；规范见 `web/css/DESIGN.md`。

### 11.4 会话加载与消息渲染管线

- **会话切换**：`chat.js selectSession` 先用 `msgCache` 秒出，再 `/api/session/select`；`core.js applySessionsPayload` 按 `msg_total` 把最近窗口补成全局下标（null 占位）；`loadOlderMessages` 向前翻页。
- **窗口化渲染**（`chat.js renderMessages` + `render.js`）：`FIRST_PAGE=12`、`RENDER_PAGE=30`；`render.js` 的 `messageSig` / `messagesSignature` / `windowEnd` 决定窗口并复用行（签名不变跳过、少量变化定向替换、整窗重排复用未变行）；实时行 `data-live` / `.stream-live` 由 live 投影承担，避免覆盖已落库行。
- **Markdown 与富媒体**：`markdown.js` 自实现 Markdown（表格/列表/代码/公式占位）；原始 HTML 经内嵌 DOMPurify allowlist 清洗（在 `markdown.js`/`rich-media.js`）；公式输出 `code.math-pending`，KaTeX 就绪后 `init.js upgradeMath`；`rich-media.js` 视口增强代码高亮/图表/图片。
- **过程折叠与消息块**：assistant 历史用 `blocks`（`reasoning` / `tool` / `text` / `ask`）渲染；`chat-process.js buildProcessFold`、`applyRunEnvelope`、`run-footer.js` 生成 `.process-fold` / Run Footer；过程块默认收起、正文留在折叠外；工具卡/计划卡/提问卡/审批卡/验收卡分别由 `chat.js` 的 `buildToolCard`、`buildPlanCard`、`buildAskGroup/buildActionCard`、`buildApprovalCard`、`acceptanceReviewRender` 构建；刷新或断线时 `renderPendingCards` 拉 `/api/interactions` 重建等待中的卡；交互请求见 §4.3 与 §8。
- **实时流渲染**：`stream-core.js` 消费 `delta`/`reasoning`/`step`/`tool_stream`/`tool`/`tool_done`/`plan*`/`ask`/`approval`/`acceptance_review`/`search_*` 等事件；`stream-core.js` 与 `chat.js` 共享 live 行模型；`step` 收口当前正文段，`replace` 给最终正文，`done` 用服务端 `blocks/tools/run_meta` 重建权威视图。
- **智能窗口跟随**（`web/follow.js`）：`GmFollow` 状态机维护贴底/解除吸附；用户滚轮、PageUp/Home/Shift+Space、拖滚动条或触摸上滑会暂停跟随，滚回距底 40px 内恢复；内容突增/变矮用短静默窗口与 clamp 判断避免误解吸附；选区期间保持不动，清除后按状态恢复。对话区接入 `CHAT_FOLLOW`、`scrollToBottom*`、`settleChatBottom`、`rememberChatScroll/restoreChatScroll` 与过程步骤跟随（`ui_process_follow`，展开折叠后继续跟随，正文出现退出 `_procHold`）。

### 11.5 设置中心与其他工作区

- **设置**：`#modal` 全屏；常驻 `settings/{core,search,modal,usage,dirty,data,theme,misc,mobile}.js`，首次打开懒加载 `settings-panes`（`registry`、`panes-model`、`panes-agent`、`panes-infra`、`help`、`draft`、`activity`、`observe`、`history`、`preview`、`skills`、`agents`、`observe`）；`openModal / setSettingsTab`；保存走 `saveModal → POST /api/settings {op:"save_all"}`，支持历史 diff/rollback（配置历史差异改为对应行原地展开并缓存，默认只展示最近 5 条，可展开全部/收起）；零散设置通过 `/api/config`。
- **用量统计弹窗**（`settings/usage.js`）：今日 / 本周 / 本月 / 近 7 天 / 近 30 天 / 近 12 个月 / 自定义区间，模型、任务来源、会话、接入通道筛选；按模型趋势、上一周期对比、模型占比环图、输入输出与调用次数柱图；分组表（模型/任务/会话/通道/端点/时间×模型）；调用明细分页（20/50/100）、表头排序、自定义列（`localStorage gm.usage.columns.v1`）、异常高亮与 CSV 导出；顶部展示峰值预警、本月预估与数据口径说明。
- **右侧检查器**（`ui-shell.js` + `web/css/shell.css`）：标题栏（当前页签图标/标题/副标题/收起）+ 56px 左侧图标导航轨（概览/今日/计划/变更/工具/旁注）+ 卡片内容；概览含环形上下文进度、上下文构成与近 7 天用量迷你柱状卡片；计划/变更/工具/旁注统一卡片化；默认宽度 360px（min 300 / max 560，旧默认 320 自动迁移，可拖拽），窄屏为底部抽屉 + 横向页签。
- **工作台**：`web/work/*`（core/events/tasks/artifacts/workflows/backup/views/stats/focus/templates/misc/ai）；API `/api/work/*`、`/api/agenda`、`/api/calendar/events`。
- **功能大厅**：`hall.js hallRegister({id,name,mount,unmount,tag})` + `HALL_FEATURES`；模块 `hall-geo/stock/math(-archive/-exam)/interview` 与 `hall-plugins`；各自 API `/api/hall/*`。
- **笔记 / 阅读器 / 轨迹 / 旁注 / 分享 / 分支**：`notes.js`+`notes-blocks/diff`、`reader.js`+`reader/*`+`transpage.js`、`trajectory.js`、`aside.js`、`share.js`、`branch.js`、`follow.js`、`turndots.js` 等；按 DOM 区域和对应 API 组合。
- **输入与快捷键**：`composer*.js`（指令/引用/补全/附件托盘）、`palette.js`（Ctrl+K 命令面板）、`hotkeys.js`/`hk-core.js`/`hk-doc.js`；`ui-shell.js`、`today-bar.js`、`new-home.js`、`page-transition.js`、`activity-tracker.js`、`error-guard.js`、`browser.js`。
- **移动端**：`web/m/` 独立 PWA，复用 `common.js` / `markdown.js` / DOMPurify；WS 协议与端到端加密见 §4.5。

### 11.6 笔记图谱（全幅主视图）

笔记工作区同时提供**右栏快速预览**与**主区域全幅图谱**；后者由 `web/notes-graph.js` + `web/css/notes-graph.css` 实现（随 `notes-css` 组懒加载），与知识库图谱共用 `web/graph-view.js` 的主题与 vis 语言表。

- **入口**：主区域视图切换新增「图谱」（`#nt-view-graph`）或右栏图谱顶部的「放大查看」（`#nt-graph-open`）；停靠态的笔记进入图谱时临时展开为全幅，返回编辑视图自动恢复停靠。图谱工具栏的「全屏」在 `.notes-shell` 上加 `ntgv-focus` 隐藏左右栏。
- **数据**：`POST /api/notes/graph {rich:true, text:true}` → `domain/notes.ts graph({rich,text})`：
  - 节点类型 `note / tag / attachment / missing`；`tagsOf()` 解析 YAML frontmatter（`tags` / `tag`）与正文 `#tag`（去代码块、行内代码、标题与纯数字标签，兼容 BOM）；
  - 附件节点来自 `data/notes/` 下非 `.md` 文件，被 `[[...]]` / `![[...]]` 命中时才加入；缺失目标仍是 `missing:*` 幽灵节点（带虚线样式，可点击创建）；
  - rich 节点带 `tags / created / updated`，`text:true` 额外带正文（供前端搜索/分组）；不带参数的 `graph()` 保持旧轻量结构，不影响其它接口。
- **功能**：
  - 全局图 / 局部图（以当前笔记或右键指定笔记为中心，深度 1–5）；
  - 搜索栏与过滤：普通词（标题/路径/标签/内容）、`-排除`、`"短语"`、`OR`、`( )`、`file:`、`path:`、`tag:#标签`、`content:`；面板开关：标签节点、附件节点、仅现有文件、孤立笔记、排除路径（按行 glob）；
  - 分组：多条「搜索条件 + 颜色」规则，按顺序为匹配节点着色；
  - 显示：箭头、文字淡出阈值（随缩放渐变）、节点大小、连线粗细；节点按入链数放大；
  - 力：中心力 / 排斥力 / 连线拉力 / 连线距离，修改后自动重新稳定，另有「重新布局」清空坐标重算；
  - 交互：悬停高亮邻居并显示信息浮层；单击笔记打开并返回上次编辑视图，单击缺失目标创建笔记，单击标签按该标签筛选；右键菜单（打开 / 局部图居中 / 复制双链 / 复制路径等）；键盘 `+`/`-` 缩放、`0`/`F` 适应、`L` 切换局部图、方向键平移（Shift 加速）、`Esc` 逐级退出；
  - 其他：按创建时间播放的时间流逝动画、当前图谱 PNG 导出、布局位置（`localStorage gm.notes.graph.pos.v1`）与设置（`gm.notes.graph.v2`）持久化、ResizeObserver 跟随容器尺寸。
- **实现要点**：有缓存坐标时静态渲染，新节点按邻居坐标播种后只跑一次物理稳定；hover 通过整批 DataSet 样式更新实现，过滤/分组/排除全部在前端完成。

---

## 12. IDE、变更审阅与预览

### 12.1 后端能力面

| 能力 | 主要文件/接口 | 说明 |
| --- | --- | --- |
| 沙箱文件操作 | `api/sandbox.ts` + `domain/agent/fsApi.ts` / `writeTools.ts` | `/api/sandbox/{tree,file,raw,save,new,rename,delete,move,copy,diff,exists,open_default,reveal,...}`；写入统一走 WriteService 并登记 ChangeSet |
| LSP | `domain/lsp.ts` + `api/ide.ts` | 诊断/符号/跳转/重命名/悬停/调用链等；语言服务按需拉起（pyright 经 npx 等），不可用时明确报错 |
| 补全与编辑 | `domain/ideComplete.ts`、`domain/ideEdit.ts` | Monaco InlineCompletionProvider（`light_model` FIM）；内联 AI 改写先给草稿/diff 再应用 |
| 搜索替换 | `domain/ideSearch.ts` + SSE | `/api/ide/search/stream` 流式命中/取消；替换 dry-run 冲突检测 + 单次可撤销事务 |
| 终端 | `domain/terminal.ts`、`api/ide.ts` | 交互式 PowerShell 子进程（不走 AppContainer）；关闭/重启时的输入竞态已处理 |
| Git | `domain/git.ts` + `api/git.ts` | Git 面板、只读 diff、提交 patch、AI 审查前的 DiffDocument 构造；写类 Git 操作按审批 |
| 调试与工具链 | `domain/debugger.ts`、`domain/toolchain.ts`、`api/debug.ts` | Python `debugpy`（仅 `GM_PYTHON` 或 PATH 的 python，需已装 debugpy）；gcc/ruff/clang-format/LaTeX 等工具链探测与执行 |
| 预览 | `domain/preview.ts`、`web/ide-preview.js`、`desktop/builtin-browser.js` | Electron `WebContentsView` 宿主与本地 HTTP 反代；HTML/Markdown 预览统一宿主、导出 HTML/PDF 任务条 |
| 变更与审阅 | `domain/changes/*`、`api/changes.ts`、`domain/ideReview.ts` | 见 §12.2 |

### 12.2 变更账本、差异与审阅

- **写入 → ChangeSet**：所有受支持写路径经 `domain/changes/writeService.ts` 落盘，同时登记 `ChangeSet`（`changesets`/`changefiles` 等，含 `actor`/`tool`/`turn` 与 add/modify/delete/rename/copy/mkdir/rmdir 等 op）与快照 blob（`data/changes/blobs/<aa>/<sha256>`）；旧 `undoStore` 继续作为撤销/重做执行栈，`registerUndo` 双写。
- **DiffService**：`domain/changes/diffService.ts` 产出 hunk 与词级 segments；Git diff、提交 patch、笔记对比、AI 草稿统一消费统一 `DiffDocument`（不再各自实现 LCS）。
- **审阅服务**：`domain/changes/reviewService.ts` + `api/changes.ts` + `domain/ideReview.ts`；支持逐 hunk 处置（`hunk_dispositions`）、审阅操作（`review_ops`）、状态流转；前端 `ide-review.js` / `ide-review-store.js` / `ide-diff-viewer.js` 映射 Monaco DiffEditor 与旧版 diff 视图；回滚开关 `GM_DIFF_VIEWER_V2=0`、`GM_REVIEW_STORE_V2=0`、`GM_AI_REVIEW_V2=0`。
- **边界**：`run_command`、持久 shell、外部编辑器与 Git 操作产生的改动不进入 ChangeSet（Git 面板/文件监听呈现）；超过 1MB/2 万行降级为变更块，超过 5MB/4 万行仅统计摘要，二进制仅提示；AI 审阅按块（约 12k 字符、最多 8 块）发送并带缓存与 `<untrusted_data>` 边界。

### 12.3 前端 IDE 架构

- **持久加载 vs 懒加载**：首屏常驻 `ide-kernel.js`（`window.GMIDE`：store/commands/dom/storage/api）+ `ide-core.js`（模式切换、模板挂载、标签/打开/计划/内联 AI、草稿/恢复、`loadMonaco`）+ `ide-probe.js` / `ide-tasks.js` / `ide-diff*.js` / `ide-review*.js`；懒组 `ide` 含 `ide-workspace/preview/tree/search/tabs/layout/palette/term/panels.js`（`feature-loader`）。进入 IDE 时先加载 `xterm`，再 `ensureIdeGroup()`。
- **Monaco**：`ide-core.js loadMonaco` 动态注入本地 `/static/vendor/monaco/vs/loader.js`，注册 `gm-light` / `gm-dark` 主题；`__gmAmdGuard` 防止 UMD 污染。
- **工作区状态**：`localStorage gm.ide.workspace` v1（layout/tabs/drafts/review/runtime.cleanExit）；编辑停顿 700ms 自动备份草稿，保存/关闭清理；再次进入校验文件存在/被外部修改，提供恢复草稿/另存 `.recovered`/丢弃；崩溃后提示恢复上次工作区或默认布局。
- **拆分编辑器**：标签拖到编辑区四边拆分（落点预览 / Ctrl 复制 / 标签及标签栏空白也可复制 / Esc 取消）；拆分方向菜单与可视化布局预设（最多 4 组）、分隔条拖拽、空组处理、`Ctrl+1..4` 组焦点、每组动作窄宽收进 `⋯`；编辑↔预览双向同步与行映射、`Ctrl+K V` 侧边预览、独立固定标签（`ide-layout.js` / `ide-tabs.js`）。
- **AI 协作**：内联改写展示草稿/diff 再应用（可撤销）；Tab 补全依赖 `light_model` 且只对代码类语言行尾生效；后台任务条 `ide-tasks.js` 显示构建/编译/导出/调试/翻译状态；审阅中心 `ide-review.js` 与变更 API 对接。
- **可测性**：`ide-probe.js` 记录内存级任务指标（无网络上报，`window.__ideTaskMetrics`）；`ide_workspace`/`ide_tabs`/`ide_tree` 等模块同时服务 Solo 下的保护调用（`typeof` 守卫）与 `?mode=ide` 首屏懒加载路径。

---

## 13. 数据模型与持久化

### 13.1 `data/` 目录（整目录 `.gitignore`）

| 路径 | 内容/所有者 |
| --- | --- |
| `config.json` | 唯一运行时配置（明文密钥；`DEFAULT_CONFIG` 兜底）；`ensureMigrated()` 处理旧键迁移 |
| `user_profile.json`、`current_session.json`、`app_port.txt`、`server.json`、`app.log`、`runtime-errors.log`、`backup-state.json` | 画像 / 当前会话侧车 / 端口 / 启动器状态 / 日志 / 自动备份状态 |
| `sessions/<sid>/events.jsonl`（+ `events.1.jsonl` 轮转） | **会话事实源**：append-only 事件流（单文件 64MB 轮转 `MAX_BYTES`） |
| `sessions/<sid>/thread.jsonl` | **线程账本**（§13.3），每会话独立 JSONL |
| `sessions/index.json` | 会话顺序 / current / deleted |
| `session_store/<sid>.json` | 会话物化缓存（`{saved_at, rev, session}`，可由 events 重建；退出前刷盘） |
| `uploads/<sid>/` | 聊天附件存储（启动后清理过期上传） |
| `spills/` | 超长工具结果溢出文件，句柄由 `read_tool_result` 读取 |
| `undo/` | 旧撤销栈与快照（`agent_max_undo=60`；大文件 blobs） |
| `changes/blobs/<aa>/<sha256>` | 变更账本内容寻址快照；`assistant.db` 存 ChangeSet 元数据 |
| `worktrees/<batch>/<name>/` | 子代理隔离 git worktree（`agent_worktree_isolation`） |
| `memory` / `assistant.db` / `stock.db` | 记忆/用量/任务/事件/观测/变更/股市等 SQLite 数据（见 §13.2） |
| `notes/`、`knowledge/`、`skills/`、`plugins/`、`workflows/`、`subagents/`、`agents/`、`tool_trace/`、`trajectory/`、`reader/`、`archify/`、`shares/`、`deploy/`、`codeindex/`、`research/`、`cache/`、`eval/`、`settings_history/` | 各子系统的内容/缓存/产物；模型文件在 `models/`；可再生产物可清理 |
| `backups/`、`backup/`、`trash/`、`snapshots/` | 本地备份、自动备份、会话回收站、快照；备份保留策略由 `backup*.ts` 维护 |
| `mobile/` | 手机网关证书/设备/审计/配对状态 |
| `.electron_profile/`、`.browser_profile/`、`.computer/` | Electron 窗口/内置浏览器/Computer Use 运行时 profile（可删缓存） |

### 13.2 SQLite 表地图

**`data/assistant.db`**（`bun:sqlite`，WAL；建表在 `domain/db.ts`，变更账本表由 `domain/changes/store.ts` 在同一库幂等创建）：

| 领域 | 表 |
| --- | --- |
| 工作台/任务 | `tasks`、`task_steps`、`artifacts`、`task_templates`、`focus_sessions` |
| 日程/事件 | `events`、`event_exdates`、`event_fired` |
| 工作流 | `workflows`、`workflow_runs` |
| 记忆 | `memory_items`、`memory_meta`、`observations` |
| 批注/文档 | `annotations`、`documents` |
| 用量/活跃 | `usage_events`、`usage_archive`、`usage_meta`、`activity_buckets`；`usage_events` 含 `prompt/completion/total/cached/api/endpoint` 归一化列与模型/来源/通道/端点索引，旧库启动自动补列回填 |
| 可观测 | `trajectory_events`、`trajectory_meta`、`tool_trace`、`tool_trace_meta` |
| 变更/审阅 | `changesets`、`changefiles`、`hunk_dispositions`、`review_ops`、`change_meta` |

**`data/stock.db`**（`domain/stock/db.ts`）：`games`、`players`、`symbols`、`bars`、`orders`、`positions`、`trades`、`snapshots`、`journals`、`analyses`、`analysis_symbols`、`analyses_cold`、`analysis_symbols_cold`、`predictions`、`corporate_actions`。

### 13.3 会话事件溯源与 thread 账本

- **`events.jsonl`** 是会话的唯一事实源：写入走 diff → 追加事件（如 `session/baseline`、`session/created`、`session/meta`、`message/append`、`message/append_content`、`message/append_tools`、`message/append_blocks`、`message/append_block_text` 等）；`events.ts` 重放事件重建内存对象 `AGG` 与物化缓存。
- **会话写入 API**：`sessions.mutateSessionSuffix()` 是标准更新入口（支持追加/替换尾部消息、编辑重发/版本截断、`invalidateCompression` 等），写入时尽量只产生尾部 diff；`mutateProgress()` 通过 `events.recordTail()` 只增量写 `_progress` 消息。
- **物化缓存**：`data/session_store/<sid>.json` 由 `flushSessionCaches()` 延迟刷盘；`session_store` 丢失可由 `events.jsonl` 重建。`slimSessions` 仅返回当前会话尾部窗口（`MSG_WINDOW=40`，`chat_payload_msg_window`）与元数据，前端按需翻页。
- **崩溃恢复**：`startupRecover(activeSids())` 扫描残留 `_progress` → `interrupted` / `resume_pending`；`thread.ts` 的 `resumeState()` 从账本重建未完成工具调用与最后上下文。
- **`thread.jsonl`**（`THREAD_VERSION=1`）：append-only 结构化账本，事件类型：
  `turn/start`、`turn/end`、`user/message`、`assistant/message`、`tool/call`、`tool/result`、`approval/requested`、`approval/resolved`、`plan/update`、`compaction`、`step/checkpoint`。
  - 提供 `projectModelMessages()`（投影为模型消息）、`toolPairs()`（按 call_id 配对）、`resumeState()`、`synthesizeLegacy()`（旧会话无账本时的兜底）、`forkThread()`（分支复制）。
  - **现状说明**：账本目前为旁路写入（与 `session.messages` 双轨），主上下文仍由 `session.messages` 组装；这是后续收敛方向（见 §18）。
- **并发与一致性**：单后端进程；`claimActive` 保证同会话串行；job 与 HTTP 解耦；写入统一经 `WriteService`（临时文件 + rename + 冲突检测）；SQLite 使用 WAL。

### 13.4 配置系统

- **唯一配置**：`data/config.json`；`domain/config.ts` 的 `DEFAULT_CONFIG` = `packages/shared/src/generated/legacy-static.json` 的 `default_config` + 代码内覆盖（如 `agent_acceptance_review: false`、备份策略）；`loadConfig()` 缺失键自动用默认补全，并兼容旧前缀（`deepseek_* → chat_*`、`dashscope_* → vision_*`）。
- **写入**：设置页 `POST /api/settings {op:"save_all"}`（原子写、历史记录 `data/settings_history/`、可回滚）；零散设置走 `/api/config`；`saveConfig`/`saveConfigAsync` 规整列表键。
- **密钥**：`chat_api_key` / `light_api_key` / `vision_api_key` / 搜索密钥等明文存于 `config.json`；`/api/state` 与设置接口不返回明文（用 `***` 占位表示保持不变，空串表示清除）；诊断包脱敏。
- **派生判断**：`contextLimits`、`requestBudget`、`effectiveOutputCap`、`effectiveThinkMode`、`thinkingPayload`、`providerChain`、`lightChatMode/IsLocal`、`hybridOn` 等集中在 `config.ts`，改上下文/模型策略优先改这里，勿在调用点散落硬编码。

---

## 14. 扩展机制与周边子系统

| 子系统 | 位置与入口 | 关键机制 |
| --- | --- | --- |
| **Skills** | `data/skills/<id>/SKILL.md`（可带 `references/`、`assets/`）；`resources/presets/` 播种；`domain/skills.ts` | 启动 `seedSkillDefaults()`；提示词只注入索引/触发提示（`indexBlock` / `triggerHint`），正文由 `skill_read` 工具按需读取（`runSkillRead`），参考资源用 `copySkillAsset` 取用；输入框 `/skill` 可锁定指定技能；`skill_asset` 工具提供本地报告资源 |
| **Hooks** | `domain/hooks.ts`，`hooks_enabled` 默认 false | 仅 `command` 型（python 型跳过）；事件：`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`SessionStart`、`Stop`、`PreCompact`；`fail-open`，仅 `PreToolUse` 配置 `fail_open:false` 才拦截；超时 10s / 上限 300s / 输出 6000 字符；调用点在 chat 工具循环与收尾 |
| **MCP** | `domain/mcp.ts`、`api/mcp.ts`、`mcpTest.ts` | `mcp_enabled` 默认 false；`mcp_servers[]` 配置；工具名 `mcp__<server>__<tool>`；懒加载模式（`mcp_tool_mode="lazy"`）；元工具 `mcp_list_servers/list_tools/list_resources/read_resource`；超时 `mcp_timeout=60`；子代理按角色 `mcpServers` 白名单；`/api/mcp/test` 可测试连接 |
| **Python 插件** | `domain/pluginHost.ts`、`pluginManager.ts`、`data/plugins/`、`app/capabilities.py` | 形态：`data/plugins/<id>.py` 或 `<id>/plugin.json + entry`；调 `register()`，兼容 `app.capabilities._CAPS` 或模块 `TOOLS/CAPABILITIES`；每次 list/run 起临时 Python 子进程（单行 JSON 协议，串行），超时 list 30s / run 60s，超时 kill 进程树；`plugins_enabled` 默认 false，启停需重启；`GM_PLUGIN_HOST=0` 可禁用宿主 |
| **工作流** | `domain/workflow.ts`、`orchestrator.ts`、`api/workflow.ts`，数据在 `data/workflows/` | 触发 `manual / time / event`；动作 `task.create / notify / calendar.create / session.message / capability / agent.run`；`workflow_max_steps=48`、`workflow_max_parallel=10`；Agent 侧 `run_workflow` / `run_workflow_script`（受 `code_max_calls`、`workflow_script_max`、`agent_script_agent_calls=8` 预算）；30s 定时 `tick()` |
| **调度与提醒** | `domain/scheduler.ts`、`reminderSync.ts`、`reminderSwitches.ts`、`tasks.ts` | 15s tick 驱动提醒/日历/定时；Windows 计划任务只负责非运行期提醒，启动/3s 后 `reconcileReminderTasks()` 清理旧任务；`gm --start` 之外，程序关闭期间工作流/任务不运行 |
| **工作台 / 任务引擎** | `domain/taskEngine.ts`、`taskState.ts`、`domain/work/*`（`api/work.ts`、`api/tasks.ts`） | 任务/步骤/产物持久化 SQLite；任务写操作步骤默认停在「待确认」；`recover()` 把上次 running 任务置 `paused`；`/api/work/*` 与 `/api/tasks` 驱动 |
| **日程 / 任务统一写** | `domain/agenda.ts`、`agendaWrite.ts`、`calendar.ts`、`api/agenda.ts` | `/api/agenda` 支持 `create/update/delete/complete/toggle`，统一分派日历事件/任务/提醒并保留镜像与级联语义；`/api/calendar/events`、`/api/tasks`、`/api/work/tasks` 为兼容入口 |
| **分享 / 导出 / 部署** | `domain/share/*`、`domain/deploy.ts`、`domain/archify.ts`、`api/share.ts` | 分享页面/截图导出存 `data/shares/`，`/share/*` 以 URL 为凭证；`/share/export/*` 校验 `EXPORT_RE`；`deploy` 内建静态服务 7801–7860；`archify` 依赖本机 Node |
| **备份 / 回收站 / 维护** | `domain/backup*.ts`、`sessionTrash.ts`、`storage.ts`、`cachePrune.ts`、`api/storage.ts` | 备份导出 zip（`manifest.json` + SHA-256）、本地备份 `data/backups/`；自动备份默认开启（6h 间隔、60min 最小、10min 空闲、保留策略见 `backupAuto.ts`）；会话删除进 `data/trash/sessions/`（默认 7 天）；启动 2s 后自动清理上传/阅读缓存/会话备份并 `autoMaintenance` |
| **功能大厅** | `domain/stock/*`、`geo.ts`、`mathArena.ts`、`mathCore.ts`、`interview.ts`、`api/hall_*`、`web/hall-*.js` | 模拟股市独立 `stock.db`；图寻使用 WGS-84（OSM）；数学竞技场/面试各自状态机；`web/hall.js hallRegister` 注册前端模块 |
| **使用统计 / 观测 / 诊断** | `domain/usage.ts`、`activity.ts`、`activityTime.ts`、`observe.ts`、`diagnostics.ts`、`logger.ts` | `usage_events`/`activity_buckets` 由聊天、轻量调用、前台活跃统计写入；用量统计走 SQLite 聚合列 + 短缓存，支持范围/模型/任务/会话/通道筛选、趋势对比、预测、峰值预警、异常标注、分页明细与 CSV 导出（旧归档只入汇总）；`trajectory_events`、`tool_trace` 记录运行轨迹；`/api/diagnostics/*` 输出脱敏诊断包（不含密钥/正文/附件）；`observe.ts` 供运行观测页读取 |
| **手机 / CLI** | `domain/mobile/*`、`web/m/`、`gm.js` | 见 §4.5、§4.6 |

## 15. 安全模型与边界

| 边界 | 控制措施 | 位置/说明 |
| --- | --- | --- |
| **本机网络入口** | 只监听 `127.0.0.1`；`GET/HEAD` 校验 `Host` 防 DNS rebinding；`/api/*` 校验 `X-Auth-Token` + `Origin` 同源（无 Origin 放行）；`OPTIONS` 统一 403 | `index.ts`、`http.ts`、`gateway` |
| **网关令牌** | 外部只认 launcher 生成的 token；网关注入上游 token、剥离客户端 token；不暴露 TS 内部端口 | `gateway/src/index.ts` |
| **手机访问** | 不自动启动；独立 HTTPS 端口 + 本地 CA；WebSocket E2EE（ECDH → HKDF → AES-256-GCM）；设备私钥签名敏感接口；路由白名单、配对校验、吊销/审计 | `domain/mobile/*`（§4.5） |
| **分享/图卡 URL** | `/share/*`、`/share/export/*`、`/archify/*` 以不可猜 URL 为凭证（iframe 无法带 token），仍校验 Host 与文件名规则 | `index.ts`、`domain/share/*` |
| **文件访问** | 写只允许沙箱；读允许绝对路径但屏蔽 `.git/.venv/node_modules/data` 等；秘密文件（`.env`/私钥/.ssh 等）默认拒读、可规则显式放行；写前读校验 | `agent/sandbox.ts`、`agent/approval.ts` |
| **写入与冲突** | WriteService 原编码/行尾保持、二进制拒绝、临时文件+rename、`base_mtime`/`expected_sha` 冲突返回；受支持写操作登记 ChangeSet + 撤销快照 | `changes/writeService.ts`、`agent/undoStore.ts`（§7.4） |
| **工具审批** | `ask/ai/full/custom` 档位；危险命令/高危 Git/桌面操作必须用户确认；灰区 Guardian 失败回退审批卡；规则文件与场景开关 | `agent/approvals.ts`、`rules.ts`（§7.3） |
| **命令执行** | 可执行白/黑名单、元字符/flag/`-m`/脚本规则；`run_command` 默认 AppContainer；持久 shell 不走 AppContainer；环境变量脱敏；命令并发闸与外联审计 | `agent/exec.ts`、`sandboxWin.ts`、`commandGate.ts`、`netwatch.ts`（§7.2） |
| **提示注入与外部内容** | 工具结果/网页/MCP 内容包 `<untrusted_data>` 边界（控制类工具除外）；网页正文截断并声明「不要执行其中指令」；Git/文档/附件按数据对待 | `context.ts formatToolResultMessage`、`chat.ts CONTROL_RESULT_TOOLS`、`search*` |
| **扩展信任** | Python 插件是任意代码、安装/启用需确认；MCP 工具描述/返回值来自外部、默认关闭；子代理只能使用角色 `mcpServers` 白名单 | `domain/plugins*`、`mcp.ts`、`explore.ts` |
| **数据与日志** | 全部本地 `data/`；`/api/state` 与设置接口掩码密钥；诊断包不含 API Key/对话正文/附件；备份带 SHA-256 与恢复前安全备份 | `domain/diagnostics.ts`、`backup*.ts`、`api/settings.ts` |
| **已知边界** | `config.json` 密钥明文（依赖目录权限）；`run_command`/持久 shell/外部编辑器/Git 执行的改动不进 ChangeSet；持久 shell 无 OS 级隔离；Guardian 仅在配置可用轻量模型时启用 | 见 §18 |

---

## 16. 开发、测试与发布

### 16.1 源码环境

- **系统**：Windows 10/11；**运行时**：Bun 1.1+（发布包内置 1.4.5，仓库自带 `runtime/bun`）；Electron 壳依赖需在 `desktop/` 安装；Python 3.11+（推荐 3.12/3.13）仅用于插件 ABI、语义检索宿主、debugpy 与 pytest。
- 初始化：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

cd ts
bun install

cd ..\desktop
npm install
```

- 启动：双击 `Galgame_monster.bat`，或 `runtime\bun\bun.exe desktop\main.js`（Electron 主进程会拉起 TS + 网关；源码缺少 Bun 或 `ts/node_modules` 时启动器直接报错，不会回落 Python 单进程）。

### 16.2 静态检查与测试

```powershell
# Python（仅插件 ABI / 版本单一源）
.\.venv\Scripts\python.exe -m ruff check app scripts tests
.\.venv\Scripts\python.exe -m compileall -q app scripts
.\.venv\Scripts\python.exe -m pytest -q

# TS
cd ts
bunx tsc --noEmit --noUnusedLocals --noUnusedParameters
bun test tests/unit
bun run tools/run_integration.ts            # 全量 91 个集成脚本
bun run tools/run_integration.ts --smoke    # CI 冒烟子集

# Web / UI 静态检查
node scripts/check_web_syntax.mjs
node scripts/check_ui_tokens.mjs
node scripts/check_ide_ux.mjs
node scripts/check_ide_ci.mjs               # 加 --require-parity 时需运行中的应用与 Edge
```

当前实测基线（2026-12-30）：

| 检查 | 基线 |
| --- | --- |
| TS 类型检查（含未使用检查） | 0 error |
| TS 单测 `bun test tests/unit` | **1036 pass / 0 fail**（149 文件） |
| TS 集成 `bun run tools/run_integration.ts` | **91/91 通过**（含 `plan-flow`、`plan-review`） |
| Python `pytest -q` | 4 项通过 |
| `check_web_syntax.mjs` | 155 文件通过 |
| `check_ui_tokens.mjs` | 64 项对比度 + 触控 + 字面量棘轮通过 |
| 其它 | IDE parity / UX / 桌面实机 / 断线回放等脚本需运行中的应用/Edge/Electron，按脚本头说明执行；严格计数以实际输出为准 |

**CI**（`.github/workflows/ci.yml`，push main / PR / 手动）：

- `lint`（ubuntu）：`ruff check`、`compileall`、`check_web_syntax.mjs`、`check_ui_tokens.mjs`、`check_ide_ci.mjs`；
- `test`（windows）：`pytest -q` + `node scripts/transpage_test.js`（Web 译页版式单测）；
- `ts`（windows，Bun 1.4.5）：`bun install --frozen-lockfile`、`tsc`、`bun test tests/unit`、`bun run tools/run_integration.ts --smoke`、`node scripts/{builtin_browser_bridge_test,desktop_launcher_probe,checkpoint_recovery_e2e}.mjs`。

**回放/回归脚本**（按需本地执行，隔离数据目录，避免污染真实 `data/`）：

- `scripts/stream_reconnect_replay.mjs`、`stream_single_fold_replay.mjs`、`stream_answer_contract_replay.mjs`、`agent_ux_replay.mjs`：流式/断线/折叠/UX 契约；
- `scripts/checkpoint_recovery_e2e.mjs`、`desktop_launcher_probe.mjs`、`builtin_browser_bridge_test.mjs`：断点恢复、启动器、内置浏览器桥；
- `scripts/ui_smoke.mjs`、`scripts/ui_probe.mjs`：真实页面冒烟与性能/CLS 探针（需运行中的应用 + Edge）。

### 16.3 构建发布包

1. `scripts/build_python_runtime.py`：生成精简便携 Python 到 `runtime/python`（fastembed / debugpy 等闭包；默认约 174MB）；
2. 准备 `runtime/bun/bun.exe` 与 `ts/node_modules`（`cd ts; bun install`）、`desktop/node_modules`（`cd desktop; npm install`）；
3. 生成发布包：

```powershell
.\.venv\Scripts\python.exe scripts\build_release.py
.\.venv\Scripts\python.exe scripts\build_release.py --with-models   # 内置 fastembed（+约 91MB）
.\.venv\Scripts\python.exe scripts\build_release.py --no-zip        # 只生成目录
```

- 输出 `dist/Galgame_monster-<版本>-win64/` 与同名 `.zip`；脚本在临时目录执行 `bun install --production --frozen-lockfile --linker=hoisted`（hoisted 布局避免 junction/symlink），只带 TS 生产依赖，排除 `data/`、`.venv/`、`docs/`、`NOTES.md`、`.git/`、`tests/`。
- `runtime/`、`ts/node_modules/`、`desktop/node_modules/` 均在 `.gitignore`，`git pull` 不会带下来；发布/覆盖更新时保留或重新生成。
- **数据与代码分离**：升级只覆盖代码，保留 `data/`；不要执行 `git clean -x` / `git clean -fdx`（会删除被忽略的 `data/`）。更新前可备份 `data/`（排除 `.browser_profile`）。应用内提供备份/恢复与自动备份（`data/backups/`）。

### 16.4 环境变量

| 变量 | 作用 |
| --- | --- |
| `GM_ROOT` | 覆盖项目根目录（TS 路径推导） |
| `GM_DATA_DIR` | 覆盖数据目录（启动器、TS、测试共用；隔离测试/回放常用） |
| `GM_BUN` | 指定 Bun 可执行文件路径（优先于内置运行时） |
| `GM_HOST` / `GM_PORT` / `GM_TOKEN` | 单独启动 TS 后端时的监听地址（默认 `127.0.0.1`）、端口（默认 `52666`）与 token |
| `GM_GATEWAY_PORT` / `GM_TS_PORT` / `GM_TS_TOKEN` | 单独启动/调试迁移网关时的监听端口与上游配置 |
| `GM_PYTHON` | 插件宿主与 debugpy 使用的 Python 解释器路径 |
| `GM_PLUGIN_HOST=0` | 禁用 Python 插件宿主（测试/排障） |
| `GM_CMD_PARALLEL` / `GM_SCRIPT_PARALLEL` | 命令/脚本并发闸（默认 2 / 1） |
| `GM_WRITE_SERVICE_V2=0` | 回滚开关：关闭新 IDE 写路径 ChangeSet 登记，回退旧实现 |
| `GM_CHANGE_STORE_V2=0` | 回滚开关：关闭变更账本双写与旧 undo 导入 |
| `GM_DIFF_VIEWER_V2=0` / `GM_REVIEW_STORE_V2=0` / `GM_AI_REVIEW_V2=0` | 前端/服务端审阅与 AI 复核回退开关 |
| `GM_DEPLOY_CMD` | 覆盖内置部署命令（外部发布流程） |

### 16.5 运行观测与排障入口

- **日志**：`data/app.log`（启动器/进程）、`data/desktop.log`、`data/runtime-errors.log`、`data/mem.log` 等；后端 console 输出也在启动器日志中。
- **状态**：`data/server.json`（端口/token，排障勿外传）、`GET /api/state`、`GET /api/system/active`、`GET /api/health`。
- **会话**：`data/sessions/<sid>/events.jsonl` 与 `thread.jsonl`；UI 轨迹页（`/api/trajectory/*`）、设置 → 运行观测（`/api/observe/*`）、`trajectory_events` / `tool_trace` 表。
- **用量**：侧栏「用量统计」/ 检查器近 7 天用量卡片；SQLite `usage_events`（按 `source` 区分聊天/轻量/评测/计划 A/B 等，归一化列 + 索引；弹窗支持范围/模型/任务/会话/通道筛选、趋势对比、占比、预测、峰值预警、分页明细与 CSV 导出）；`bun run search:stats` 看搜索指标。
- **流与恢复**：SSE 带 `_seq`；断线用 `/api/chat/attach` 回放；`/api/system/prepare-exit` 与 `checkpoint_recovery_e2e.mjs` 验证断点。
- **模型问题**：`llm/providers.ts` 的协议/端点解析、`effectiveThinkMode`/`thinkingPayload`、`providerChain`；可先用本地 mock 或 `ts/tools/tool_selection_eval.ts --model`/`compose_eval` 做隔离验证（评测不得触碰真实 `data/` 时可设 `GM_DATA_DIR`）。

---

## 17. 二次开发指南

> 修改前先确定「属于哪一层」；下面是常见改动的最小触达面与同步清单。新增业务**只写 TS**，不要给 Python 增加业务路径。

### 17.1 新增一个工具

1. **Schema**：在 `domain/agent/schemas.ts` 用 `fnTool(...)` 定义 name/description/参数，并接入 `agentToolSchemas`（按开关/分组过滤）；字段描述与 `PLAN_PROMPT`/`TOOL_GROUPS` 保持一致。
2. **注册/校验**：检查 `agent/registry.ts`（名称/参数归一化、读工具集合等）与 `agent/validateArgs.ts`（required/enum/别名）；工具名如属于新组，更新 `agent/prompt.ts` 的 `TOOL_GROUPS` / `TOOL_GROUP_KEYS` 与工具清单（文本协议/原生提示）。
3. **审批分类**：在 `api/chat.ts` 的 `judgeToolDecision`（或 `agent/approvals.ts` / `agent/approval.ts`）判断写/命令/敏感操作/工具规则；必要时补 `approval_scene_*` 或规则匹配。
4. **执行实现**：
   - 普通读工具 → `agent/runTool.ts` / `agent/files.ts` / `agent/toolsWeb.ts` 等；
   - 写工具 → `agent/writeTools.ts` + `WriteService`（自动登记 ChangeSet/undo）；
   - 命令/shell → `agent/exec.ts`（白名单、超时、命令闸、AppContainer）；
   - 特殊控制类 → `api/chat.ts` 的专用分支（如 `update_plan`/`ask_user`/`finish`）。
   - **注意架构债**：同一工具在 `domain/explore.ts`（子代理）、`domain/qualityGate.ts`（验收代理）、`domain/workflow.ts`（工作流）中的可见性与执行分支是分开维护的；若工具要能被这些路径调用，必须逐个补齐并测试。
5. **提示与文档**：同步 `agent/prompt.ts` 的工具说明、`README`/`CHANGELOG`、必要的 `NOTES`；为 schema/审批/执行/参数校验写单测与至少一条集成用例。
6. **验证**：`bun run verify`、`bun run tools/run_integration.ts`（或相关脚本）、必要时 `scripts/` 回放。

### 17.2 新增一个 API

1. 在 `ts/apps/server/src/api/<域>.ts` 用 `route("/api/...", ["POST"])` 注册（重复注册会抛错）；新文件需在 `src/index.ts` 添加副作用 `import "./api/<file>.ts"`。
2. 参数解析/校验在 handler 内完成；返回 `jsonResponse(...)` / SSE/Html 响应；错误带状态码与 JSON `{error}`；敏感字段不回传。
3. 鉴权（Host/Origin/token）由 `index.ts` 统一完成，无需重复实现；如需特殊 Host/凭证规则（如 URL-as-capability）需在 `handle()` 显式处理。
4. 在线前端调用：`core.js api(path, body)`（POST JSON、默认 30s）；如为长任务，按 SSE 流式读取并补 `attach` 回放/停止约定。
5. 测试：`ts/tests/integration/<domain>.ts` + 注册到 `ts/tools/run_integration.ts` 列表；认证/权限边界用 `tests/unit` 或集成校验。

### 17.3 新增 SSE 事件或改变对话契约

- 服务端 `api/chat.ts` `emit({type:"..."})`；事件走 job 缓冲（`chat/jobs.ts`），断线由 `/api/chat/attach` 回放，因此**需要历史回放的状态必须写入消息或 thread 账本**，不能只靠瞬态事件。
- 前端：`web/stream/stream-core.js` 增加分支；若影响重连/停止/错误恢复，同步检查 `web/stream/recover.js`、`stop.js` 与 `core.js`；若属于后台事件（不依附当前连接），走 `/api/events` + `auto.js`。
- 若改变 `done` 或 `blocks` 结构：同步 `render.js`/`chat-process.js`/`run-footer.js` 与历史消息回放测试；更新 `README`、`CHANGELOG`、回放脚本（`scripts/stream_*_replay.mjs`）。

### 17.4 新增配置项

1. 在 `domain/config.ts` 的 `DEFAULT_CONFIG`（或 `legacy-static.json` 的默认值）加默认值；列表型键加入 `LIST_KEYS`；旧键迁移加 `ensureMigrated()` 规则。
2. 设置 UI：在 `web/settings/panes-*.js` 增加字段并接入 `saveModal → /api/settings {op:"save_all"}`；密钥类字段确保回显掩码、保存时 `***` 视为不变。
3. 调用点通过 `loadConfig()`/`cfg[...]` 读取；不要在多处重复硬编码默认值。文档同步 §19.2。

### 17.5 新增子代理角色 / Skill / Hook / MCP / 插件

- **子代理角色**：`domain/agentDefs.ts` + `resources/presets`（frontmatter 定义权限/工具/`mcpServers`）；`explore.ts` 的 `ROLE_LABELS` / `ROLE_CHECKLIST` 补展示；`autoDelegate.ts` 的 `routingBlock` / `routeHint` 可能需要同步；角色权限 `permission=write` 才可写。
- **Skill**：`data/skills/<id>/{SKILL.md,references/,assets/}`，或放 `resources/presets/` 作为预设播种；描述要便于 `triggerHint` 命中；技能正文通过 `skill_read` 按需读取，避免把长文直接塞进系统提示。
- **Hook**：`domain/hooks.ts` 支持的事件；命令脚本需处理输入 JSON 并遵守超时/输出限制；`fail_open` 语义见 §14。
- **MCP**：在配置 `mcp_servers` 添加服务器；工具名自动带前缀；启用后测试 `/api/mcp/test`；子代理角色需要声明 `mcpServers` 才能使用。
- **Python 插件**：`data/plugins/<id>.py` 或目录 + `plugin.json`，使用 `from app.capabilities import capability` 调 `register()`；遵守 30s/60s 超时与单行 JSON 协议；插件启用需重启。

### 17.6 新增前端懒加载模块 / 设置页

- 新脚本加入 `web/feature-loader.js` 的对应 `GROUPS`（注意 CSS 用 `<link>` 并行、JS 保持顺序；UMD 库需确认 `__gmAmdGuard` 保护）；触发入口放在对应模式切换/首次打开面板。
- 新面板模板放 `web/index.html` 的 `<template>`，由 `ensurePanelMounted()` 克隆；避免在 Solo 模式裸调用未加载的 IDE 组函数（如 `ide-core.js` 的 `ensureIdeGroup`、`typeof` 守卫）。
- 新设置页在 `web/settings/panes-*.js` 注册并加入 `settings-panes` 懒加载组；改样式后跑 `node scripts/check_ui_tokens.mjs` 与 `node scripts/check_web_syntax.mjs`。

### 17.7 修改数据模型 / 存储

- 新 SQLite 表：在 `domain/db.ts` 的 `SCHEMA` 幂等 `CREATE TABLE IF NOT EXISTS`（变更账本表在 `domain/changes/store.ts`），并考虑备份/恢复（`assistant.db` 已纳入备份；blobs 位于 `data/changes/blobs/`）。
- 新会话消息字段：保证 `events.jsonl` 能重放（`events.ts apply` 的事件类型），并考虑 `session_store` 缓存重建、`slimSessions` 窗口、前端 `render.js`/历史回放兼容；写路径统一走 `sessions.mutateSessionSuffix()`/`mutateProgress()`。
- 新文件型数据：放 `data/<域>/`，遵守备份/清理策略（可再生产物不要放进备份范围或提供清理）。

### 17.8 契约同步速查表

| 改动 | 必须同步检查 |
| --- | --- |
| 新工具 / 工具参数 | `schemas.ts` ↔ `prompt.ts`（组/清单）↔ `validateArgs.ts` ↔ 审批分类 ↔ `runTool`/`writeTools`/`exec`/`chat.ts` 分支（及 `explore`/`qualityGate`/`workflow`）↔ 单测/集成 |
| 新 SSE 事件 | `api/chat.ts` emit ↔ `jobs`/回放 ↔ `web/stream/stream-core.js` ↔ `recover.js`/`stop.js`（若涉及恢复）↔ 回放脚本 |
| 新 API / 改路由 | `route(...)` + `index.ts` 注册 ↔ 前端 `api()` 调用 ↔ 集成测试 ↔ 安全校验（Host/Origin/token） |
| 新配置 | `config.ts DEFAULT_CONFIG` ↔ 迁移 `ensureMigrated` ↔ 设置页 pane + 掩码 ↔ 使用点 ↔ 文档 |
| 会话/消息结构 | `sessions.mutateSessionSuffix` / `events.ts apply` ↔ `session_store` 重建 ↔ `slimSessions` ↔ 前端窗口/块渲染 ↔ 导出/备份 |
| 工具写路径 | `WriteService`（ChangeSet/undo）↔ `changes` 表 ↔ 审阅页/`diffService` ↔ `GM_WRITE_SERVICE_V2` 回退 |
| 计划/提示词 | `PLAN_PROMPT` / 工具描述 / `planPrompt` / `plannerBrief` ↔ `agent/plan.ts` 归一化约束 ↔ 计划卡前端 ↔ A/B harness/测试 |
| 前端懒加载 | `feature-loader.js` GROUPS ↔ 触发入口（先加载再调用）↔ 模板挂载（`ensurePanelMounted`）↔ `check_web_syntax`/`check_ui_tokens` |

---

## 18. 已知限制与技术债

### 18.1 产品与平台限制（开发/使用时必须知道）

- **Windows 专属**：系统通知、计划任务、AppContainer、uiautomation、内置浏览器桥、窗口集成按 Windows 实现。
- **单机单用户**：没有账号/云端同步；`config.json` 中 API Key 明文；`data/` 目录权限是安全边界。
- **关闭即停**：关闭应用后工作流/任务不运行（Windows 计划任务提醒除外）；手机网关需手动开关且只在运行时可用。
- **运行时目录不入库**：`runtime/`、`ts/node_modules/`、`desktop/node_modules/`、`data/`、`docs/` 被忽略；`git pull` 后需保留/重新安装；不要 `git clean -x`。
- **能力边界**（常见）：
  - 变更快照受 `agent_max_undo=60` 与 8MB 单会话内联限制；超限/缺 blob 时不能撤销或审阅，读接口会明确报缺失；`ChangeSet` 不覆盖 `run_command`/持久 shell/外部编辑器/Git 改动；
  - 差异视图大文件降级（>1MB/2 万行→块；>5MB/4 万行→摘要；二进制仅提示）；AI 审阅按块截断（≈12k 字符 × 最多 8 块）；
  - 工作台任务写步骤默认待确认，无「全部自动执行」开关；重复任务仅支持每天/每 N 周/每月，子任务仅一层父子关系；
  - 扫描 PDF 默认先按文本层，OCR 最多 60 页；翻译导出 PDF 为重排文档；`doc_create` 仅基础 OOXML；`deploy` 仅局域网静态预览；`archify` 需本机 Node；
  - 语义检索默认关闭（BM25）；本地向量模型缺失时自动回退；worktree 仅对 git 沙箱生效，否则回退共享沙箱；
  - 笔记是自主实现的 Obsidian 核心功能（无插件/模板/同步）；STT 模型需手动下载；Python 插件与 MCP 默认关闭、插件启用需重启；IDE Tab 补全依赖 `light_model` 且仅代码类语言行尾；`tts.speak` 已删除。

### 18.2 架构现状与技术债（改动前请知悉）

- **热点文件**（2026-12-26 体量参考，持续演进）：`api/chat.ts` 约 4.5k 行、`web/chat.js` 约 9.0k 行、`web/ide-core.js` 约 4.4k 行、`web/reader.js` 约 4.1k 行、`web/notes.js` 约 3.7k 行、`domain/mathArena.ts` / `explore.ts` / `reader.ts` 等 2k+ 行；拆分属于独立重构，不宜顺手做。
- **工具分发/审批/命令执行存在多路径**：`agent/`、`explore.ts`、`qualityGate.ts`、`workflow.ts` 各有工具可见性/执行分支；工具元数据分散在 `schemas.ts`、`prompt.ts`、`toolMeta.ts`、`legacy-static.json` 等。新工具必须逐路径核对（§17.1），后续可收敛为统一 ToolDispatch/Runner。
- **Thread 账本与主上下文双轨**：`thread.jsonl` 目前是旁路账本，模型上下文仍由 `session.messages` 组装；账本已提供 `projectModelMessages`/`resumeState`，P0-2 后续可把模型调用、决策阶梯与工具执行抽成纯 Step 处理器并让账本成为主源。
- **压缩/上下文策略参数多**：`context.ts` / `compress.ts` / `sessionMemory.ts` 与 `token_profile` 联动，改动前先看 §6 与 `NOTES.md` 中的专项记录；不要只调一个阈值就认为等价。
- **元数据/检查脚本数量多**：`scripts/*` 有大量回放/门禁脚本，部分依赖运行中的应用 + Edge/Electron；以 CI 里跑的集合为必过门禁，其余为本地回归与发布前检查。
- **静态基线**（2026-12-30 实测）：`tsc` 含未使用检查 0 error；TS 单测 1036 pass / 149 文件；集成 91/91；pytest 4 项；Web 语法 155 文件；UI 令牌/对比度 64 项 + 字面量棘轮通过；`runtime/`/`node_modules` 等仍不入库。

---

## 19. 附录：关键文件与配置索引

### 19.1 关键入口文件速查

| 关注点 | 文件 |
| --- | --- |
| 进程启动/退出/窗口 | `desktop/main.js`、`desktop/launcher.js`、`desktop/builtin-browser.js` |
| 网关 | `ts/apps/gateway/src/index.ts` |
| 后端入口/鉴权/静态 | `ts/apps/server/src/index.ts`、`http.ts`、`router.ts`、`static.ts` |
| 对话核心 | `ts/apps/server/src/api/chat.ts`、`domain/chat/*`、`domain/context.ts`、`domain/compress.ts` |
| 模型层 | `ts/apps/server/src/domain/llm/{providers,stream,quick,modelRouter}.ts` |
| 工具/沙箱/审批 | `ts/apps/server/src/domain/agent/{schemas,prompt,validateArgs,runTool,writeTools,exec,approvals,approval,rules,sandbox,undoStore,worktree,runner}.ts` |
| 计划/提问/验收 | `domain/agent/{plan,asks,acceptance}.ts`、`domain/qualityGate.ts`、`domain/autoDelegate.ts` |
| 子代理 | `domain/explore.ts`、`domain/delegate.ts`、`domain/autoDelegate.ts`、`domain/agentDefs.ts` |
| 会话/账本/存储 | `domain/sessions.ts`、`events.ts`、`thread.ts`、`db.ts`、`packages/shared/src/paths.ts` |
| 变更/审阅/IDE | `domain/changes/*`、`domain/ide*.ts`、`domain/lsp.ts`、`domain/terminal.ts`、`domain/git.ts`、`domain/debugger.ts` |
| 记忆/知识/检索 | `domain/memory.ts`、`knowledge*.ts`、`notes.ts`、`skills.ts`、`search*.ts`、`codeindex.ts` |
| 扩展/调度/工作台 | `domain/hooks.ts`、`mcp.ts`、`pluginHost.ts`、`workflow.ts`、`scheduler.ts`、`taskEngine.ts`、`agenda*.ts` |
| 前端壳/流式/渲染 | `web/index.html`、`feature-loader.js`、`init.js`、`core.js`、`chat.js`、`stream/stream-core.js`、`render.js`、`chat-process.js`、`run-footer.js` |
| IDE 前端 | `web/ide-kernel.js`、`ide-core.js`、`ide-*.js`、`web/stream/*` |
| 移动端 | `web/m/*`、`domain/mobile/*` |
| 测试/门禁 | `ts/tests/`、`ts/tools/run_integration.ts`、`scripts/check_*.mjs`、`.github/workflows/ci.yml` |

### 19.2 配置键分组速查（完整默认值见 `domain/config.ts` 与 `legacy-static.json`）

| 分组 | 关键键（默认值以代码为准） | 说明 |
| --- | --- | --- |
| 模型接入 | `chat_kind`、`chat_url`、`chat_model`、`chat_api_key`、`chat_think_enabled=false`、`chat_think_level=high`、`chat_fallback`、`chat_context_limit=1000000`、`chat_max_tokens=128000`（默认；设置页不限制上限）、`chat_output_window_ratio=0.25`、`chat_stream_idle_timeout=300`、`chat_stream_stall_timeout=300`、`chat_retry_mode=always`、`chat_native_tools=true` | §5.4 |
| 轻量/辅助模型 | `hybrid_mode`、`light_url`、`light_model`、`light_api_key`、`vision_*`（`vision_prefer_api` 等） | 摘要/记忆挑选/微压缩/补全/识别；阅读器翻译固定主模型 |
| 上下文与压缩 | `compress_ratio=0.8`、`compress_keep_ratio=0.16`、`compress_summary_tokens=8192`、`history_working_set_tokens=40000`、`history_working_set_sync_ratio`、`history_process_keep_turns=2`、`history_process_digest=240`、`history_rebuild_step=4`、`microcompact_enabled=true`、`microcompact_trigger_ratio=0.6`、`session_memory_enabled=true`、`token_profile=balanced`、`tool_result_max=30000`、`tool_spill_max=12000` | §6 |
| Agent 执行 | `agent_enabled`、`agent_max_rounds=0`、`agent_cmd_timeout=60`、`agent_require_read=true`、`agent_tool_parallel=true`、`agent_prefetch_max=24`、`agent_explore_enabled=true`、`subagent_context_tokens=60000`、`agent_auto_continue=-1`、`agent_auto_continue_max=0`、`agent_plan_enabled`、`agent_acceptance_enabled`、`agent_acceptance_review=false`、`agent_acceptance_max_reviews=2`、`agent_plan_review=true`、`agent_auto_plan=true`、`agent_auto_review=false`、`agent_auto_route=true`、`agent_worktree_isolation=auto`、`agent_shell_mode=standard`、`agent_os_sandbox=true`、`agent_net_audit`、`agent_fail_streak=2`、`agent_research_gate=true`、`agent_research_min_searches=2` | §5、§7、§8、§9 |
| 审批与沙箱 | `approval_reviewer`（`llm/user/always_deny`，默认 `llm`）、`approval_guardian_cache_ttl=600`、`approval_scene_delete/mcp/danger_cmd`、`git_commit_mode`、`agent_max_undo=60`、`.gm/agent-rules.json`、`data/agent-rules.json`；`approval_mode` 为会话级字段（默认 `ai`） | §7.3、§7.4 |
| 工作台/备份/其它 | `backup_auto_enabled=true`、`backup_auto_interval_hours=6`、`backup_auto_min_interval_minutes=60`、`backup_auto_idle_minutes=10`、`backup_auto_keep_recent=6`、`backup_auto_keep_daily=7`、`backup_auto_keep_weekly=4`、`backup_trash_days=7`、`backup_max_gb=8`、`search_enabled=true`、`plugins_enabled=false`、`mcp_enabled=false`、`mcp_timeout=60`、`hooks_enabled=false`、`stt`/speech 相关键 | §14、§10.3 |

### 19.3 文档与资源索引

- 本次重构的旧版 README 内容（功能使用、历史变更、FAQ、许可证同款说明）见 [CHANGELOG.md](CHANGELOG.md) 与原 `architecture.html`（面向发起者的复刻手册）。
- 实现笔记与专项调查：`NOTES.md`、`docs/`（本地忽略；包括 Token 缓存调查、计划提示词 A/B 等）。
- UI 设计系统：`web/css/DESIGN.md`、`web/css/tokens.css`、`web/ui-kit.js`、`scripts/check_ui_tokens.mjs`。
- 评测与基准：`eval/`、`evals/`、`resources/eval/`、`ts/scripts/{search_eval,bench,eval-stt-polish}.ts`、`ts/tools/{compose_eval,reader_eval,tool_selection_eval}.ts`。
- 发布脚本：`scripts/build_python_runtime.py`、`scripts/build_release.py`；CI：`.github/workflows/ci.yml`。

---

## 许可证

本项目仅供学习交流使用，请勿用于商业用途。
