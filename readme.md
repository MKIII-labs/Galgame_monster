<div align="center">
  <img src="app-512.png" alt="Galgame Monster" width="96" height="96" />
  <h1>Galgame Monster</h1>
  <p><strong>Windows 本机 AI 工作台</strong> —— 对话、Agent、IDE、阅读翻译、知识库与自动化，集中在同一个桌面窗口。</p>
  <p>
    <img src="https://img.shields.io/badge/Platform-Windows-0078D4?logo=windows&logoColor=white" alt="Platform: Windows">
    <img src="https://img.shields.io/badge/Runtime-Bun%20%2B%20TypeScript-3178C6" alt="Runtime: Bun + TypeScript">
    <img src="https://img.shields.io/badge/Shell-Electron-47848F?logo=electron&logoColor=white" alt="Shell: Electron">
    <img src="https://img.shields.io/badge/UI-Vanilla%20JS-F7DF1E?logo=javascript&logoColor=000" alt="UI: Vanilla JS">
    <img src="https://img.shields.io/badge/Version-3.16.0-2ea44f" alt="Version">
    <img src="https://img.shields.io/badge/License-MIT-green" alt="License: MIT">
  </p>
</div>

---

Galgame Monster 是一个**本地优先、单用户**的 AI 工作台：把「和 AI 对话 → 让它读写代码 → 审阅并撤销改动 → 整理知识与日程 → 在手机上继续」串成一条完整工作流，而不是把一堆网页应用塞进浏览器标签。

- **本地运行**：只监听 `127.0.0.1`，会话、配置、记忆与产物全部保存在 `data/`
- **模型自持**：任意 OpenAI 兼容接口或 Anthropic 原生协议，轻量任务可单独配置模型
- **单一后端**：HTTP / SSE / 调度 / 静态资源 / 手机网关都在一个 Bun + TypeScript 进程内，避免多运行时状态分叉
- **可审阅、可回滚**：写入经过沙箱与审批，变更进入 ChangeSet，支持差异审阅与撤销

## 功能亮点

| 模块 | 能力 |
| --- | --- |
| **AI 对话** | 流式输出、过程折叠与思维链、TL;DR、全会话对话大纲一键跳转、断线自动恢复与检查点续跑 |
| **Agent** | 工具调用、读写 / 命令 / 桌面操作、沙箱与审批档位、计划卡、提问卡、验收与质量门、子代理并行探索与自动派发 |
| **本地 IDE** | Monaco 编辑器、文件树、多标签与拆分编辑组、LSP、终端、Git、预览、调试、AI 补全 / 改写与差异审阅 |
| **阅读与知识** | PDF / Word / PPT 阅读与对照翻译、术语表与批注、笔记与关系图谱、知识库、长期记忆与用户画像 |
| **联网与检索** | 多搜索引擎、查询规划与 facet 覆盖、正文抓取与引用溯源、代码库语义索引 |
| **自动化** | 工作台任务与产物、日程与提醒（Windows 计划任务，程序关闭也能弹）、工作流、系统通知中心与免打扰 / 静默时段 |
| **多端访问** | Electron 桌面端、局域网 HTTPS/WSS 手机配对、CLI（`gm.js`）、内置功能大厅与插件面板；手机端「在桌面继续」交接（最近会话 / 文字草稿 / 待处理）与断连重连提示 |
| **扩展机制** | Skills、Hooks、MCP、Python 工具插件、统一命令与搜索中心（Ctrl+K，跨会话全文 / 笔记 / 知识库 / 代码索引 / 文件 / 设置）与可改键快捷键（预设方案、冲突提示） |
| **体验与可访问性** | 统一待处理行动中心、站内弹窗 / 浮层 / Toast 反馈体系、载入 / 慢提示 / 失败重试三态、草稿与可逆操作；模态 `aria-modal` 契约、读屏状态与流式节流播报、图谱与图表数据表 / 文字摘要、减弱动效降级 |

## 架构一览

```mermaid
flowchart LR
  subgraph Entry["入口"]
    D["Electron 桌面窗口"]
    B["本机浏览器"]
    C["CLI gm.js"]
    M["手机浏览器"]
  end
  G["迁移网关<br/>token 校验 / 转发"]
  S["Bun + TS 单一后端<br/>HTTP · SSE · 调度"]
  W["原生 Web UI<br/>无框架 · 无构建"]
  P["Python 按需子进程<br/>插件 ABI · 语义宿主 · debugpy"]
  DB[("data/<br/>JSON · JSONL · SQLite")]
  EXT["模型 API / 搜索 / 外部站点"]

  D --> W
  W -->|"X-Auth-Token"| G
  B --> G
  C --> G
  G --> S
  M -->|"HTTPS/WSS 配对网关"| S
  S --> DB
  S -->|"按需 spawn"| P
  S --> EXT
```

- **Electron 壳**：只负责窗口、托盘、启动器与内置浏览器，不做业务决策。
- **迁移网关**：本机对外端口，校验 token 后转发到内部随机端口的 TS 后端，零业务逻辑。
- **前端**：原生 HTML / CSS / JS，无打包步骤；`feature-loader.js` 按工作区分组懒加载，改完刷新即可验证。
- **数据**：`events.jsonl` 是会话事实源（事件溯源），`session_store/*.json` 是可重建的物化缓存；SQLite 承载用量、任务、日程、变更账本等结构化数据。

## 快速开始

### 环境要求

- Windows 10 / 11
- [Bun](https://bun.sh/) 1.1+（发布包内置 `runtime/bun`）
- Node.js（安装 Electron 壳依赖）
- Python 3.11+（可选：仅插件 ABI、语义检索宿主、debugpy 与 pytest 需要）

### 从源码运行

```powershell
# 1. Python 环境（可选）
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

# 2. 安装依赖
cd ts; bun install; cd ..
cd desktop; npm install; cd ..

# 3. 启动（Electron 主进程会自动拉起 TS 后端与迁移网关）
Galgame_monster.bat
# 或
runtime\bun\bun.exe desktop\main.js
```

> 首次启动后打开 **设置 → 模型接入**，填写接口地址、模型名与 API Key 即可开始对话。配置保存在 `data/config.json`。

### 发布包

```powershell
.\.venv\Scripts\python.exe scripts\build_release.py
# 输出 dist/Galgame_monster-<版本>-win64/ 与同名 zip
```

发布包已内置精简 Python 运行时，并附带 `readme.md`、`CHANGELOG.md` 与使用/技术说明书 `architecture.html`；`--with-models` 可附带本地向量模型，`--no-zip` 只生成目录。数据目录与代码分离，升级只覆盖代码并保留 `data/`。

## 开发与测试

```powershell
# TS：类型检查、单元测试、集成测试
cd ts
bunx tsc --noEmit --noUnusedLocals --noUnusedParameters
bun test tests/unit
bun run tools/run_integration.ts --smoke   # 冒烟子集
bun run tools/run_integration.ts           # 全量集成

# Web / UI 静态门禁
cd ..
node scripts/check_web_syntax.mjs
node scripts/check_ui_tokens.mjs
node scripts/check_ux_gates.mjs     # 原生弹窗 0 / 首屏脚本预算 / 模态可访问 / 术语 / P2 资产
node scripts/hotkeys_test.js        # 快捷键注册表与说明同源
node scripts/check_ide_ci.mjs       # IDE 收尾门禁（含上述 Web / UX 门禁）

# Python：插件 ABI 与版本单一源
.\.venv\Scripts\python.exe -m pytest -q
```

当前基线（2026-12-31）：`tsc` 0 error；TS 单测 1048 pass / 149 文件；集成冒烟 38/38；Web 语法 167 文件；UI 令牌 / 对比度 64 项与字面量棘轮通过；UX 门禁通过（首屏 60 脚本约 1731KB ≤ 1750KB、单脚本 ≤ 430KB、15 项可访问性 / 性能 / 搜索 / 交接资产）；快捷键单测 93/93；`check_ide_ci` 22/22（IDE UX 静态验收 74/74）。

CI 见 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)（包含语法、令牌、UX 回归门禁与 IDE 收尾门禁）。

### 二次开发速查

| 改动 | 主要触点 |
| --- | --- |
| 新增 API | `ts/apps/server/src/api/*.ts` 注册 `route()`，在 `src/index.ts` 副作用导入；补 `ts/tests/integration/` |
| 新增工具 | `domain/agent/{schemas,prompt,validateArgs}.ts` + 审批分类 + 执行实现；同时核对子代理 / 验收 / 工作流分支 |
| 新增配置 | `domain/config.ts` 的 `DEFAULT_CONFIG` + 设置页 pane + 掩码与迁移规则 |
| 新增前端模块 | `web/feature-loader.js` 分组懒加载 + 对应入口；样式只引用 `web/css/tokens.css` 令牌 |
| 会话 / 消息结构 | 同步 `events.ts` 重放、`sessions.mutateSessionSuffix`、`session_store` 缓存与前端渲染 |

更完整的使用指南、分层、请求链路、数据模型与契约见 [architecture.html](architecture.html)（使用与技术说明书）；日常实现决策与踩坑记录在本地 `NOTES.md`（`.gitignore`，未入库）。

## 项目结构

```text
Galgame_monster/
├─ Galgame_monster.bat     # Windows 启动入口（Electron 壳）
├─ gm.js                   # 终端客户端
├─ version.json            # 版本唯一源（TS / Python / Electron 跟随）
├─ desktop/                # Electron 主进程、启动器、内置浏览器桥
├─ ts/                     # Bun/TS 后端（apps/server、apps/gateway、packages/shared、tests）
├─ web/                    # 原生前端（index.html、core.js、chat.js、ide-*.js、css、m、vendor）
├─ app/                    # Python 插件 ABI 最小底座
├─ scripts/                # 检查、回放、构建与桌面回归脚本
├─ resources/              # 预设 Skill、评测夹具与可选模型
├─ tests/ · eval/ · evals/ # pytest、评测任务与基准夹具
├─ data/                   # 运行时数据（.gitignore，含会话 / 配置 / 记忆 / 备份）
└─ docs/                   # 本地专项笔记（.gitignore）
```

## 数据与配置

- 运行时配置集中在 `data/config.json`；设置页保存走 `/api/settings`，每次保存生成可回滚的历史快照（`data/settings_history/`）。
- API Key 等敏感字段在读取接口中脱敏为 `***`，保存时保持不变；`data/` 目录权限即安全边界。
- 常用环境变量：

| 变量 | 作用 |
| --- | --- |
| `GM_DATA_DIR` | 覆盖数据目录（隔离测试 / 回放常用） |
| `GM_ROOT` | 覆盖项目根目录 |
| `GM_BUN` | 指定 Bun 可执行文件路径 |
| `GM_HOST` / `GM_PORT` / `GM_TOKEN` | 单独启动 TS 后端时的监听地址、端口与 token |
| `GM_PYTHON` | 插件宿主与 debugpy 使用的 Python 解释器 |
| `GM_PLUGIN_HOST=0` | 禁用 Python 插件宿主 |

完整配置键与默认值见 `ts/apps/server/src/domain/config.ts` 与 `ts/packages/shared/src/generated/legacy-static.json`。

## 已知限制

- **仅支持 Windows**：系统通知、计划任务、AppContainer、内置浏览器桥等按 Windows 实现。
- **单机单用户**：无账号与云端同步；关闭应用后工作流 / 任务不运行（Windows 计划任务的提醒除外），手机网关需手动开启且仅在运行时可用。
- **部分操作不进入撤销账本**：`run_command`、持久终端、外部编辑器与 Git 操作产生的改动不在 ChangeSet 中；超大文件审阅会降级为摘要。
- **可访问性走查方式**：仓库未内置 `axe-core`，UX 可访问性检查以自定义静态 / 运行时审计子集 + 键盘 / 读屏走查为准。
- **手机交接范围**：桌面端每 20 秒轮询一次手机交接状态（非实时推送），只同步会话、文字草稿与待处理提示，不同步图片 / 文档附件。
- **扩展默认关闭**：MCP、Hooks、Python 插件按需启用；Python 插件启用后需重启加载。

## 文档

- [CHANGELOG.md](CHANGELOG.md) — 版本变更记录
- [architecture.html](architecture.html) — 使用与技术说明书（普通用户入门 + 开发者架构参考）
- [web/css/DESIGN.md](web/css/DESIGN.md) — UI 设计体系（令牌、组件与对比度约束）
- 应用内 **设置 → 帮助** — 面向使用者的功能说明
- 本地 `NOTES.md` 与 `docs/` — 开发过程笔记（未入库，仅本机保留）

## 许可证

[MIT License](LICENSE) © mkiii-labs
