# 评测协议（可复现）

目标：同一份代码、同一个模型、同一组任务，任何人重跑都能得到相近结果；失败题也会保留。

评测工具当前全部在 `ts/` 下运行（先 `cd ts`）。运行产物默认写入仓库根目录的 `eval/runs/`，该目录已被 `.gitignore` 忽略。

## 工具一览

| 命令 | 作用 | 是否调用模型 |
|---|---|---|
| `bun run scripts/bench.ts dry-run` | 校验任务集与夹具（bench + coding）是否齐全 | 否 |
| `bun run scripts/bench.ts run --base-url <URL> [--token T]` | 跑基准任务（`resources/eval/bench_tasks.json` 与 `evals/coding/tasks/*.json`） | 是 |
| `bun run scripts/search_eval.ts` | 离线检索评测（默认 `tests/search_eval/golden.jsonl`） | 否 |
| `bun run tools/compose_eval.ts --golden eval/compose/golden.jsonl` | 输入优化离线评测（可加 `--judge N` 调用主模型评审） | 可选 |
| `bun run tools/reader_eval.ts <pdf/docx/pptx> [lang]` | 阅读器学术翻译评测（术语命中、编号/引用保持等） | 否 |
| `bun run scripts/search_stats_report.ts` | 检索统计数据汇总 | 否 |

## 基准评测（bench）

`bench.ts run` 要求应用已在运行，并且模型 / 密钥已配置。每道题会：复制夹具到临时沙箱 → 新建会话（带 `sandbox` + `agent_enabled`）→ 发 prompt → 等流结束 → 拉会话消息统计工具调用 → 按 `expect` 检查产物。

```bash
cd ts

# 1. 只校验任务集与夹具，不花钱
bun run scripts/bench.ts dry-run

# 2. 跑一条烟雾测试
bun run scripts/bench.ts run --base-url http://127.0.0.1:8080 --token <TOKEN> \
  --only bug_fix --repeat 1 --out ../eval/runs/smoke

# 3. 正式基线：每条重复 3 次
bun run scripts/bench.ts run --base-url http://127.0.0.1:8080 --token <TOKEN> \
  --repeat 3 --out ../eval/runs/2026-12-19/<model>
```

可选参数：

- `--base-url <URL>`（或环境变量 `GM_BASE_URL`）：必填
- `--token <T>`（或环境变量 `GM_TOKEN`）
- `--only <task-id>`
- `--repeat <N>`（默认 1）
- `--out <dir>`（默认 `eval/runs/<YYYY-MM-DD>`）

输出：`<out>/result.json`，包含每次运行的 `ok`、耗时、工具调用与逐项 `checks`。

## 任务集与夹具

- `resources/eval/bench_tasks.json`：6 个 bench 任务（`bug_fix`、`refactor`、`tool_pipeline`、`asset_mc`、`web_voxel`、`ui_restore`），夹具在 `resources/eval/fixtures/`。
- `evals/coding/tasks/*.json`：3 个 coding 任务与 `evals/coding/fixtures/` 夹具。
- `eval/compose/golden.jsonl` / `real.jsonl`：输入优化评测样本。
- `tests/search_eval/golden.jsonl`：检索排序与引用评测样本。

## 判定口径

- `bench` / `coding`：任务自己的 `expect` 断言（文件内容 / 命令退出码 / 视觉指标 / 工具轨迹）全部通过，且流正常结束（出现 `done` 事件）。
- `search_eval`：默认阈值 `domain_hit >= 0.8`、`citation_ok == 1.0`、`unsupported_ok >= 0.9`。
- `compose_eval`：读 `eval/compose/golden.jsonl` 调 `/api/compose` 计算确定性指标；`--judge` 时额外用主模型评审。

## 已知局限

- `temperature=0` 也不保证完全确定，必须看重复区间。
- bench 只覆盖「任务集 + 判定」这一层，和产品实际交互链路存在差异。
- 任务集样本较小，不适合对外宣称绝对强弱。
