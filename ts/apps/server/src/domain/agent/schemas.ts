/**
 * 只读工具的原生 function schema：对齐 app/agent/schemas.py 里 list_dir / read_file 的定义。
 * 完整工具目录（写 / 命令 / 搜索 / 能力域）随迁移逐步补齐。
 */
import * as mcp from "../mcp.ts";
import { chatItems } from "../capabilities.ts";
import { extraToolSchemas, readOnlyExtraToolSchemas } from "./extraTools.ts";
import type { ExtraSchemaOptions } from "./extraTools.ts";

type Dict = Record<string, unknown>;

/** 能力定义里的简写类型 → JSON Schema。 */
function capProp(value: unknown): Dict {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Dict;
  const raw = String(value ?? "").trim();
  const t = raw.replace(/\?$/, "").toLowerCase();
  if (t === "str" || t === "time") {
    return t === "time"
      ? { type: "string", description: "YYYY-MM-DD HH:MM 或 epoch 秒" }
      : { type: "string" };
  }
  if (t === "int") return { type: "integer" };
  if (t === "秒") return { type: "integer", description: "秒" };
  if (t === "bool") return { type: "boolean" };
  if (t === "list") return { type: "array", items: { type: "string" } };
  if (t === "0-1") return { type: "number", minimum: 0, maximum: 1 };
  return { type: "string" };
}

/** 能力工具（calendar / task / memory / note / stock / doc / observe / skill / llm）的原生 schema。 */
export function capabilityToolSchemas(): Dict[] {
  return chatItems().map((cap) => {
    const props: Dict = {};
    const inferred: string[] = [];
    for (const [key, value] of Object.entries(cap.schema)) {
      props[key] = capProp(value);
      const raw = String(value ?? "").trim();
      if (!raw.endsWith("?")) inferred.push(key);
    }
    const required = cap.required.length ? cap.required : inferred;
    return {
      type: "function",
      function: {
        name: cap.id.replace(/[^A-Za-z0-9_-]+/g, "_"),
        description: cap.description,
        parameters: {
          type: "object",
          properties: props,
          additionalProperties: false,
          ...(required.length ? { required } : {}),
        },
      },
    };
  });
}

function fnTool(
  name: string,
  description: string,
  props: Dict,
  required: string[],
): Dict {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties: props,
        additionalProperties: false,
        ...(required.length ? { required } : {}),
      },
    },
  };
}

function fnName(schema: Dict): string {
  const fn = schema["function"];
  return fn && typeof fn === "object" ? String((fn as Dict)["name"] ?? "") : "";
}

/**
 * 原生工具清单去重（同名只保留第一次出现的定义）。
 *
 * 服务商要求 function name 唯一（重复会整单 400，我们只能降级成文本协议）；
 * 能力工具与本地补的 schema 可能撞名（如 memory_apply），这里统一兜底。
 */
export function dedupeToolSchemas(list: Dict[]): Dict[] {
  const seen = new Set<string>();
  const out: Dict[] = [];
  for (const schema of list) {
    const name = fnName(schema);
    if (name) {
      if (seen.has(name)) {
        // 同名 schema 会让服务商整单 400；保留第一份，但必须留下排查线索
        console.log(`[工具] 同名 schema 已忽略：${name}`);
        continue;
      }
      seen.add(name);
    }
    out.push(schema);
  }
  return out;
}

/** tool_search：按组名 / 关键词解锁本轮未下发的工具组（下一轮生效）。 */
function toolSearchSchema(): Dict {
  return fnTool(
    "tool_search",
    "查找并解锁本轮未下发的工具组（visual / image / asset / audio / workflow / "
      + "utility / diagram / lsp / explore_jobs / output）。解锁后下一轮即可直接调用",
    {
      query: { type: "string", description: "组名或关键词，如 visual / 素材 / 音频 / 提醒" },
      group: { type: "string", description: "可选：直接指定组名" },
    },
    ["query"],
  );
}

/**
 * 从原生工具清单里摘掉本轮未挂载的工具组；有工具被摘掉时补一条 tool_search。
 * hidden 为空时原样返回（对齐 native_tool_schemas 的 hidden_tools 行为）。
 */
export function applyHiddenTools(list: Dict[], hidden: Set<string>): Dict[] {
  if (!hidden.size) return list;
  const out = list.filter((s) => !hidden.has(fnName(s)));
  if (out.length < list.length) out.push(toolSearchSchema());
  return out;
}

/**
 * 判断模型调用的工具名是否在本轮已下发的清单里。
 *
 * 能力 id 里的点在下发的 schema 名里会被替换成下划线（doc.read → doc_read）；
 * 模型按提示词里的点号写法调用时，两种形式都应算「已下发」，
 * 否则会在执行前被误判成「本轮没有下发这个工具」。
 */
export function toolNameMounted(name: string, mounted: Set<string> | null): boolean {
  if (!mounted) return true;
  if (mounted.has(name)) return true;
  const underscored = name.replace(/\./g, "_");
  return underscored !== name && mounted.has(underscored);
}

function readToolSchemas(): Dict[] {
  return [
    fnTool("list_dir", "列出目录内容", {
      path: { type: "string", description: "目录路径；未选择沙箱目录时用绝对路径" },
    }, ["path"]),
    fnTool("read_file",
      "读取单个文件（带行号；单次最多 1MB，超过用 start / limit 分段）。"
      + "多个文件请用 read_files，按内容搜索请用 search_files。也支持 "
      + ".pdf / .docx / .xlsx / .pptx（自动抽出正文）；PDF 可直接传 page 按页读"
      + "（返回页码与行号区间，不用猜行号）；扫描件没有文本层时会报错，"
      + "这时改用 doc_read 并传 pages（如 \"289-292\"）按页 OCR",
      {
        path: { type: "string", description: "文件路径；未选择沙箱目录时用绝对路径" },
        start: { type: "integer", description: "起始行，从 1 开始" },
        limit: { type: "integer", description: "最多读多少行" },
        page: { type: "integer", description: "PDF 专用：按页读取（1 起），返回该页正文与整篇行号区间" },
        raw: { type: "boolean", description: "true = 返回原文（不加行号），便于精确匹配与统计" },
      }, ["path"]),
    fnTool("read_files", "一次读取多个文件（最多 16 个）。要看多个文件时优先用它，少跑几轮", {
      paths: {
        type: "array", items: { type: "string" },
        description: "文件路径列表（未选择沙箱目录时用绝对路径）",
      },
      start: { type: "integer", description: "起始行，从 1 开始" },
      limit: { type: "integer", description: "每个文件最多读多少行" },
      raw: { type: "boolean", description: "true = 返回原文（不加行号）" },
    }, ["paths"]),
    fnTool("search_files",
      "按正则搜索文件内容（每个文件默认列 5 处，可带上下文或只统计数量）；"
      + "path 可限定目录或单个文件；按语义 / 符号找代码请用 search_code", {
      pattern: { type: "string" },
      path: { type: "string", description: "可选：限定目录或单个文件（沙箱内路径），默认沙箱根" },
      glob: { type: "string", description: "文件名过滤，如 *.py" },
      context: { type: "integer", description: "每处命中前后各显示几行（0–5，默认 0）" },
      max_per_file: { type: "integer", description: "每个文件最多列几处（默认 5）" },
      count_only: { type: "boolean", description: "true = 只统计每个文件命中几处，不返回原文" },
    }, ["pattern"]),
    fnTool("skill_read",
      "读取一个 Skill 的完整步骤；带 file 参数时读取 references/ 下的参考文件",
      {
        name: { type: "string", description: "Skill 名称或 id（见系统提示里的 Skill 索引）" },
        file: { type: "string", description: "参考文件名（如 references/示例.md）" },
      }, ["name"]),
    fnTool("skill_asset",
      "把 Skill 附带的离线资产（字体 / ECharts / Mermaid / 模板 / 脚本）复制到沙箱内，"
      + "供交付物本地引用；用前先 skill_read 看该 Skill 说明里的路径",
      {
        skill: { type: "string", description: "Skill 名称或 id，如 html-report" },
        file: {
          type: "string",
          description: "Skill 内资产相对路径，如 assets/js/echarts.min.js、canvas-fonts/Outfit-Regular.ttf",
        },
        dest: { type: "string", description: "沙箱内目标相对路径，如 report/_shared/js/echarts.min.js" },
      }, ["skill", "file", "dest"]),
  ];
}

function writeToolSchemas(): Dict[] {
  return [
    fnTool("write_file",
      "覆盖或创建整个文件。覆盖已有文件前必须先 read_file；"
      + "若返回 READ_REQUIRED / STALE_VERSION，按「恢复」提示重读后重试",
      { path: { type: "string" }, content: { type: "string" } },
      ["path", "content"]),
    fnTool("edit_file",
      "精确替换文件中的一段文本（old 必须唯一）。"
      + "编辑已有文件前必须先 read_file；old 不唯一时给出更长的片段",
      { path: { type: "string" }, old: { type: "string" }, new: { type: "string" } },
      ["path", "old", "new"]),
    fnTool("multi_edit",
      "一次替换文件中的多处文本（原子：任一处失败都不写盘）。"
      + "适合多 hunk 重构；old 仍须唯一，重复内容用 replace_all=true",
      {
        path: { type: "string" },
        edits: {
          type: "array", items: {
            type: "object",
            properties: {
              old: { type: "string" },
              new: { type: "string" },
              replace_all: { type: "boolean" },
            },
            required: ["old", "new"],
          },
        },
      },
      ["path", "edits"]),
    fnTool("apply_patch",
      "应用 unified diff 补丁（单文件，@@ -a,b +c,d @@ hunk 形式）。"
      + "补丁上下文在目标行附近匹配，任一 hunk 失败都不写盘",
      {
        path: { type: "string" },
        patch: { type: "string", description: "unified diff 文本，可含多个 @@ hunk" },
      },
      ["path", "patch"]),
    fnTool("notebook_edit",
      "编辑 .ipynb 的一个单元格：替换 / 插入 / 删除（按 cell_id 或 0 起下标定位）",
      {
        path: { type: "string" },
        operation: { type: "string", enum: ["replace", "insert", "delete"] },
        cell_id: { type: "string", description: "notebook 单元格 id（优先于 cell_index）" },
        cell_index: { type: "integer", description: "0 起下标；负数从末尾算" },
        source: { type: "string", description: "替换 / 插入的单元格内容" },
        cell_type: { type: "string", description: "insert 时的类型，默认 code" },
      },
      ["path", "operation"]),
    fnTool("make_dir", "创建目录", { path: { type: "string" } }, ["path"]),
    fnTool("move_file", "重命名或移动文件",
      { from: { type: "string" }, to: { type: "string" } },
      ["from", "to"]),
    fnTool("copy_file", "复制文件（沙箱内）；目标已存在时需要 overwrite=true",
      {
        from: { type: "string" }, to: { type: "string" },
        overwrite: { type: "boolean", description: "目标已存在时是否覆盖，默认 false" },
      },
      ["from", "to"]),
    fnTool("delete_file", "删除文件或空目录", { path: { type: "string" } }, ["path"]),
    fnTool("download_file",
      "把 URL 直接下载到沙箱（内容不进上下文，适合大文件 / 二进制 / 要逐字节一致；"
      + "默认不覆盖已有文件）",
      {
        url: { type: "string", description: "http(s) 地址" },
        path: { type: "string", description: "沙箱内的目标相对路径" },
        overwrite: { type: "boolean", description: "目标已存在时是否覆盖，默认 false" },
      },
      ["url", "path"]),
  ];
}

function runToolSchemas(): Dict[] {
  return [
    fnTool("run_command",
      "在沙箱内执行一条命令并拿到输出（构建 / 测试 / 脚本 / git 均可，"
      + "例如 pytest、npm test、go test ./...、cargo build）。"
      + "不支持管道、重定向、后台常驻进程；也不支持 python -c / node -e 内联代码，"
      + "代码请先写成沙箱内的脚本文件",
      {
        argv: {
          type: "array", items: { type: "string" },
          description: "命令与参数，如 [\"python\",\"-m\",\"pytest\",\"-q\"]",
        },
        cwd: { type: "string", description: "工作目录，沙箱内相对路径，默认沙箱根" },
        timeout: { type: "integer", description: "超时秒数，默认 60，最大 600" },
      },
      ["argv"]),
    fnTool("shell",
      "持久终端（PowerShell）：同一会话内 cd / 环境变量 / 后台进程都会保留。"
      + "适合管道、交互式命令、起 dev server 后再继续操作；"
      + "一次性命令优先用 run_command（更快、输出更干净）。"
      + "run 在 wait 秒内收集输出；命令还没结束就用 read 继续取；"
      + "input 向交互式命令写 stdin；status 查看存活状态 / 工作目录 / 最近输出；"
      + "interrupt 发 Ctrl+C；close 关闭终端",
      {
        action: {
          type: "string",
          enum: ["run", "read", "interrupt", "close", "input", "status"],
          description: "默认 run",
        },
        command: { type: "string", description: "run 时必填，整条命令行（可含管道）" },
        text: { type: "string", description: "input 时写入终端的内容" },
        enter: { type: "boolean", description: "input 后是否补回车，默认 true" },
        wait: { type: "integer", description: "run 等待输出秒数，默认 8，最大 60" },
      },
      ["action"]),
    // 参数对齐 Python 的 _t_run_workflow_script / run_script：都是 {code, timeout?}
    fnTool("run_script",
      "用一段 Python 脚本批量编排多次工具调用（循环 / 条件 / 并发 / 复杂计算）。"
      + "脚本里 gm.call(\"read_file\", path=...) 拿结果、gm.parallel([...]) 并发、"
      + "gm.log() 实时日志、gm.tools() / gm.help() 查工具；只有 print 的输出回到对话。"
      + "默认只读沙箱内文件；设置里打开后可直接写文件 / 执行命令"
      + "（写入仍限沙箱内，且会先问你）",
      {
        code: {
          type: "string",
          description: "完整 Python 源码；gm 已自动注入，不要自己写 import gm",
        },
        timeout: { type: "integer", description: "超时秒数，默认 120，最大 600" },
      },
      ["code"]),
    fnTool("run_workflow_script",
      "脚本化工作流：写一段 Python，用循环/条件/变量组合多次工具调用、多个 DAG 工作流"
      + "与命名子代理。脚本里 wf.call(tool, **args)、wf.parallel([...])、wf.workflow(spec)"
      + "（同步跑一个 DAG）、wf.workflow_text(spec)、wf.agent(name, task)、"
      + "wf.agents([{agent, task}, ...])、wf.pipeline([names], task)、wf.log(...)；"
      + "只有 print 的最终输出回传模型。"
      + "适合「扫描 N 个文件 → 分组 → 每组派一个子代理 → 汇总」这类脚本天生擅长的编排。"
      + "默认只读；完全放权或设置开关后可写/命令（脚本内不再逐次弹审批）；"
      + "子代理的写权限跟随各自定义，每次写仍走审批。",
      {
        code: { type: "string", description: "完整 Python 源码" },
        timeout: { type: "integer", description: "超时秒数，默认 300，最大 600" },
      },
      ["code"]),
  ];
}

function gitToolSchemas(): Dict[] {
  return [
    fnTool("git_status",
      "查看 Git 状态：当前分支、领先/落后、改动文件（已暂存与未暂存）",
      {}, []),
    fnTool("git_diff",
      "看某个文件相对 Git 的改动（unified diff）。"
      + "改完后想确认「到底改了什么」用它，不要凭记忆复述",
      {
        path: { type: "string", description: "沙箱内的相对路径" },
        staged: { type: "boolean", description: "true = 看暂存区相对 HEAD 的改动" },
      },
      ["path"]),
    fnTool("git_log", "看最近的提交记录（hash / 日期 / 作者 / 标题）", {
      limit: { type: "integer", description: "条数，默认 20" },
    }, []),
  ];
}

function planToolSchemas(): Dict[] {
  const stepProps = {
    id: { type: "string", description: "可选；plan_patch 用 id 定位" },
    text: { type: "string", description: "这一步要做什么（具体到文件/验证点）" },
    status: { type: "string", enum: ["pending", "doing", "done", "blocked"] },
    milestone: { type: "string", description: "可选：归属哪个里程碑 id" },
    verify: { type: "string", description: "怎么验证这一步" },
    deps: { type: "array", items: { type: "string" } },
    ref: { type: "string", description: "可选：证据引用（file:line / 验收项 id）" },
    accept: { type: "array", items: { type: "string" }, description: "可选：关联的验收项 id" },
  };
  return [
    fnTool("update_plan",
      "更新当前任务的执行计划（活文档，不是一次性清单）。需要动手的任务"
      + "（改文件 / 跑命令 / 多步分析 / 读多个文件）**开工前必须先调用它**。"
      + "大型任务用 milestones 拆成 2–6 个里程碑（每个里程碑要独立可验证、有可演示产物），"
      + "每个里程碑 2–6 步；简单任务用 steps 给 1–8 步。"
      + "每步写清「动词 + 目标 + 验证方式（verify）」；有依赖写 deps。"
      + "执行中用 status 标 pending / doing / done / blocked。"
      + "中途发现新事实、某步失败、或里程碑完成时，**不要另起一份新计划**，"
      + "改用 plan_patch 增删改步骤并写 reason + log。"
      + "纯聊天或单次只读不要调用。",
      {
        goal: { type: "string", description: "这次任务的目标（一句话）" },
        done_when: {
          type: "array", items: { type: "string" },
          description: "整体完成判据：可机检 / 可演示的结果，2–6 条",
        },
        milestones: {
          type: "array", items: {
            type: "object",
            properties: {
              id: { type: "string", description: "可选，如 M1；不填自动编号" },
              title: { type: "string", description: "里程碑要交付的能力（用户可见）" },
              done_when: { type: "string", description: "这个里程碑独立可验证的完成判据" },
              steps: {
                type: "array", items: {
                  type: "object",
                  properties: {
                    id: { type: "string", description: "可选，如 M1S1" },
                    text: { type: "string" },
                    status: { type: "string", enum: ["pending", "doing", "done", "blocked"] },
                    verify: { type: "string" },
                    deps: { type: "array", items: { type: "string" } },
                    ref: { type: "string" },
                    accept: { type: "array", items: { type: "string" } },
                  },
                  required: ["text"],
                },
              },
            },
            required: ["title"],
          },
        },
        steps: {
          type: "array", items: { type: "object", properties: stepProps, required: ["text"] },
        },
        retro: {
          type: "string",
          description: "可选：收尾复盘（实际结果 / 与计划的偏差 / 可复用经验），整份计划完成后写",
        },
        log: {
          type: "array", items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["decision", "discovery"] },
              text: { type: "string" },
            },
            required: ["kind", "text"],
          },
          description: "可选：随计划一起记录决策 / 发现（最多各保留 20 条）",
        },
        note: { type: "string", description: "可选备注" },
      },
      []),
    fnTool("plan_patch",
      "在不重发整份计划的前提下调整现有计划（活文档）。用于：发现新事实 / 某步失败 / "
      + "里程碑完成 / 用户改了要求。可改状态、拆步骤、加里程碑、删步骤，并把"
      + "「为什么改」写进 reason、把发现写进 log。每次调用都会让计划版本 +1。",
      {
        reason: { type: "string", description: "为什么改计划（写进决策日志）" },
        goal: { type: "string", description: "可选：更新目标" },
        done_when: {
          type: "array", items: { type: "string" },
          description: "可选：更新整体完成判据",
        },
        add_milestones: {
          type: "array", items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              done_when: { type: "string" },
              steps: {
                type: "array", items: {
                  type: "object",
                  properties: {
                    text: { type: "string" },
                    status: { type: "string", enum: ["pending", "doing", "done", "blocked"] },
                    verify: { type: "string" },
                    deps: { type: "array", items: { type: "string" } },
                    ref: { type: "string" },
                    accept: { type: "array", items: { type: "string" } },
                  },
                  required: ["text"],
                },
              },
            },
            required: ["title"],
          },
        },
        add_steps: {
          type: "array", items: {
            type: "object",
            properties: {
              milestone: { type: "string", description: "归属里程碑 id（默认当前里程碑）" },
              text: { type: "string" },
              status: { type: "string", enum: ["pending", "doing", "done", "blocked"] },
              verify: { type: "string" },
              deps: { type: "array", items: { type: "string" } },
              ref: { type: "string" },
              accept: { type: "array", items: { type: "string" } },
            },
            required: ["text"],
          },
        },
        update_steps: {
          type: "array", items: {
            type: "object",
            properties: {
              id: { type: "string", description: "要改的步骤 id" },
              text: { type: "string" },
              status: { type: "string", enum: ["pending", "doing", "done", "blocked"] },
              verify: { type: "string" },
              deps: { type: "array", items: { type: "string" } },
              ref: { type: "string" },
              accept: { type: "array", items: { type: "string" } },
            },
          },
        },
        remove_steps: { type: "array", items: { type: "string" } },
        log: {
          type: "array", items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["decision", "discovery"] },
              text: { type: "string" },
            },
            required: ["kind", "text"],
          },
        },
        retro: { type: "string" },
        note: { type: "string" },
      },
      []),
  ];
}

function reminderSchema(): Dict {
  return fnTool(
    "set_reminder",
    "设置单次提醒（at 用绝对本地时间 YYYY-MM-DD HH:MM，repeat 可空 / daily / weekly）",
    {
      at: { type: "string", description: "绝对本地时间 YYYY-MM-DD HH:MM（不要写「明天」）" },
      text: { type: "string", description: "一句话提醒内容" },
      repeat: { type: "string", enum: ["", "daily", "weekly"] },
    },
    ["at", "text"],
  );
}

function askUserSchema(): Dict {
  return fnTool("ask_user",
    "向用户提问；一次可问多个问题；允许多选的问题把 multiple 设为 true。"
    + "每个选项建议写成 {label, desc, recommended}：label 是一行标题，"
    + "desc 用一句话说明代价 / 影响（做方案对比时很有用），recommended 标出你推荐的那个。"
    + "只传字符串也兼容，但没有说明与推荐。"
    + "如果这件事必须由用户在你够不到的地方**亲手完成**（登录 / 扫码 / 装依赖 / "
    + "点系统弹窗 / 插设备），把 action 设为 true，前端会弹「等待你操作」卡，"
    + "用户做完点「我已完成」你再继续",
    {
      questions: {
        type: "array", items: {
          type: "object",
          properties: {
            question: { type: "string" },
            options: {
              type: "array", items: {
                type: "object",
                properties: {
                  label: { type: "string", description: "选项标题（一行）" },
                  desc: { type: "string", description: "这个方案的代价 / 影响，一句话" },
                  recommended: { type: "boolean", description: "是否推荐这一项" },
                },
                required: ["label"],
              },
            },
            multiple: {
              type: "boolean",
              description: "该题是否允许多选；题目会自动标注（多选）",
            },
            action: {
              type: "boolean",
              description: "true = 需要用户亲手操作的一步（不是选择题）",
            },
            detail: {
              type: "string",
              description: "action=true 时的一句话说明：为什么要你来做",
            },
            items: {
              type: "array", items: { type: "string" },
              description: "action=true 时的操作清单，一步一条",
            },
          },
          required: ["question"],
        },
      },
    },
    ["questions"]);
}

/** 只读 / 对话模式：只给读取类 + 联网检索 + 提问 / 收尾。 */
export function readOnlyToolSchemas(
  cfg: Dict = {}, opts: ExtraSchemaOptions = {},
): Dict[] {
  return [...readToolSchemas(), ...readOnlyExtraToolSchemas(cfg, opts),
    ...capabilityToolSchemas(), reminderSchema(), askUserSchema(), finishSchema(true)];
}

/** 纯对话（无 Agent、无沙箱）：只给不依赖沙箱的联网检索 / 提问 / 收尾工具。 */
export function chatSearchToolSchemas(
  cfg: Dict = {}, opts: ExtraSchemaOptions = {},
): Dict[] {
  const keep = new Set(["web_search", "fetch_url", "research_note"]);
  const net = extraToolSchemas(cfg, opts).filter((s) => {
    const fn = (s as Dict)["function"] as Dict | undefined;
    return keep.has(String(fn?.["name"] ?? ""));
  });
  return [...net, ...capabilityToolSchemas(), reminderSchema(), askUserSchema(), finishSchema(true)];
}

/** Agent 模式：读取 + 写入 + 命令 + 计划 + 验收 + 扩展工具 + finish。 */
export function agentToolSchemas(
  cfg: Dict = {}, opts: ExtraSchemaOptions = {},
): Dict[] {
  const lspOn = cfg["lsp_enabled"] !== false;
  const workflowOn = cfg["workflow_enabled"] !== false;
  const planOn = cfg["agent_plan_enabled"] !== false;
  const acceptanceOn = cfg["agent_acceptance_enabled"] !== false;
  return [
    ...readToolSchemas(), ...writeToolSchemas(), ...runToolSchemas(),
    ...gitToolSchemas(),
    ...(planOn ? planToolSchemas() : []),
    reminderSchema(), askUserSchema(),
    ...(acceptanceOn ? [acceptanceSchema()] : []),
    ...extraToolSchemas(cfg, opts),
    ...capabilityToolSchemas(),
    finishSchema(false),
  ].filter((s) => {
    const name = String(((s as Dict)["function"] as Dict | undefined)?.["name"] ?? "");
    if (!lspOn && name.startsWith("lsp_")) return false;
    if (!workflowOn && (name === "run_workflow" || name.startsWith("workflow_"))) return false;
    if (!workflowOn && name === "run_workflow_script") return false;
    if (!planOn && (name === "update_plan" || name === "plan_patch")) return false;
    if (!acceptanceOn && name === "acceptance") return false;
    return true;
  });
}

/**
 * 末尾追加 MCP 工具（对齐 native_tool_schemas 里的 mcp.tool_schemas()）。
 * MCP 关闭时返回空表；外部服务故障也不影响内置工具。
 * 由于罗列工具需要握手（异步），这里单独提供 async 版本，调用方按需 await。
 */
async function withMcpSchemas(base: Dict[]): Promise<Dict[]> {
  try {
    return [...base, ...(await mcp.toolSchemas())];
  } catch {
    return base;
  }
}

/** 只读 / 对话模式的完整 schema（含 MCP）。 */
export function readOnlyToolSchemasAsync(
  cfg: Dict = {}, opts: ExtraSchemaOptions = {},
): Promise<Dict[]> {
  return withMcpSchemas(readOnlyToolSchemas(cfg, opts));
}

/** Agent 模式的完整 schema（含 MCP）。 */
export function agentToolSchemasAsync(
  cfg: Dict = {}, opts: ExtraSchemaOptions = {},
): Promise<Dict[]> {
  return withMcpSchemas(agentToolSchemas(cfg, opts));
}

/** acceptance：可选的机检验收项（不是开工门槛）。 */
function acceptanceSchema(): Dict {
  return fnTool(
    "acceptance",
    "可选的机检验收项（不是开工门槛）：每条写清「要验证什么」+「用哪个工具/命令检查」+「期望结果」。"
      + "验收项根据任务自己推导，不要套模板。set 定义；run 跑安全只读检查；"
      + "run_command 类检查在主循环执行后用 record 记录；"
      + "标准过时用 revise 改 text/check/expect，或 drop=true 删除（必须写 reason）；"
      + "status 查看；clear 清空。",
    {
      action: {
        type: "string",
        enum: ["set", "run", "record", "revise", "status", "clear"],
      },
      criteria: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            text: { type: "string", description: "要验证什么" },
            check: {
              type: "object",
              properties: {
                tool: { type: "string" },
                args: { type: "object" },
              },
              required: ["tool"],
            },
            expect: {
              type: "object",
              description: "期望结果：contains / not_contains / regex；"
                + "visual_check 可用 fps_min / fps_max / console_errors_max / draw_calls_max / "
                + "sharpness_min / contrast_min / blank_score_max / ssim_min；"
                + "asset_validate 可用 missing_max / unreadable_max / duplicates_max；"
                + "mesh_inspect 可用 triangles_min / triangles_max / vertices_max / materials_max / "
                + "textures_max / degenerate_max / missing_textures_max / bbox_x_max / bbox_y_max / "
                + "bbox_z_max；命令类可为空",
            },
          },
          required: ["text", "check"],
        },
      },
      id: { type: "string", description: "record / revise 时的验收项 id" },
      passed: { type: "boolean", description: "record 时该项是否通过" },
      evidence: { type: "string", description: "record 时的证据（命令输出 / 检查结果摘要）" },
      reason: { type: "string", description: "revise 时说明为什么原验收标准不再适用" },
      drop: { type: "boolean", description: "revise 时直接删除这条过时的验收项" },
    },
    ["action"],
  );
}

/** finish：显式收尾声明（只有真正做完 / 要交给用户拍板时才调用）。 */
function finishSchema(readOnly: boolean): Dict {
  const note = readOnly
    ? "当前是只读 / 对话模式：没有执行过任务时，直接把内容写在正文里结束即可，"
      + "不会被判成「未完成」；只有确实要显式收尾一次分析任务时才调用它。"
    : "只有本轮用过工具时，系统才要求显式收尾；纯聊天、纯问答直接写正文即可，"
      + "不会被判成「未完成」。";
  return fnTool(
    "finish",
    "声明本轮任务已完成并交付（**显式收尾开关**）。只有确实做完、或确实要交给用户"
      + "拍板时才调用；调用后本轮立刻结束。还有计划步骤没做完、或还要读 / 写 / 跑命令时"
      + "**不要**调用它，直接继续干活。" + note
      + "如果上一轮验收驳回的 blocking 项在实际环境下确实不该判不通过，"
      + "用 challenges 带类型与证据申诉，由验收代理裁决；不要默默放弃或空口豁免。",
    {
      summary: {
        type: "string",
        description: "面向用户的交付说明：交付了什么 / 如何验证 / 还有什么没做。"
          + "不要写沙箱路径、临时脚本、目录项数量这类内部细节",
      },
      details: {
        type: "string",
        description: "可选：内部操作明细（删了哪些临时文件、目录项变化、"
          + "跑过的关键命令 / 校验）。只在完成卡的「操作明细」里折叠展示，不要写进 summary",
      },
      incomplete: {
        type: "array",
        items: { type: "string" },
        description: "确实做不了、留给用户的后续事项（可选）",
      },
      quality_waiver: {
        type: "string",
        description: "可选：验收子代理连续驳回 3 次或无法验证时，"
          + "写清为什么按现状收尾（不写则会被继续驳回）",
      },
    },
    [],
  );
}

