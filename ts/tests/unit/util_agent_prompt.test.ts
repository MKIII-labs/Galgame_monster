/**
 * Agent 提示装配：intentHint / capabilityBoundary / toolDecisionPrompt /
 * visualPrompt 与 buildAgentPrompt 的关键分支。文件名排在 core.test.ts 之后。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { scenePrompt } from "../../apps/server/src/domain/chat/assembly.ts";
import "../../apps/server/src/domain/capBuiltin.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentDynamicParts,
  buildAgentPrompt,
  calendarHint,
  capabilityBoundary,
  capToolName,
  fileHint,
  groupsForText,
  hiddenToolNames,
  intentHint,
  intentHintPrompt,
  memoryHint,
  notesHint,
  PROMPT_REVISION,
  reminderHint,
  searchToolGroups,
  sessionToolUnlocked,
  stockHint,
  toolDecisionPrompt,
  visualPrompt,
  webHint,
} from "../../apps/server/src/domain/agent/prompt.ts";

const box = mkdtempSync(join(tmpdir(), "gm-agent-prompt-"));

afterAll(() => {
  try {
    rmSync(box, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* 忽略 Windows 句柄残留 */
  }
});

describe("intentHint 规则路由", () => {
  test("空文本与超长文本不提示", () => {
    expect(intentHint("")).toBeNull();
    expect(intentHint("   ")).toBeNull();
    expect(intentHint("提".repeat(4001))).toBeNull();
  });

  test("提醒：必须同时有提醒词与时间线索", () => {
    expect(reminderHint("提醒我")).toBeNull();
    expect(reminderHint("提醒我一下这个功能怎么用")).toBeNull();
    const hit = reminderHint("提醒我明天上午9点交作业");
    expect(hit?.tool).toBe("set_reminder");
    expect(hit?.confidence).toBe(0.9);
    expect(String(hit?.args["text"])).toBe("交作业");
    expect(hit?.args["at"]).toBeUndefined();
  });

  test("提醒：绝对时间会被提取", () => {
    const hit = reminderHint("提醒我 2026-12-01 08:30 交周报");
    expect(hit?.args["at"]).toBe("2026-12-01 08:30");
  });

  test("记忆：记住 / 回忆分别落到 remember 与 search", () => {
    expect(memoryHint("记住：我喜欢雨天")?.tool).toBe("memory.remember");
    expect(memoryHint("记住：我喜欢雨天")?.args["text"]).toBe("我喜欢雨天");
    expect(memoryHint("你还记得上次说的吗")?.tool).toBe("memory.search");
  });

  test("日程：查看类走 list，带时间走 create，只有词没有时间不提示", () => {
    expect(calendarHint("查看我的日程")?.tool).toBe("calendar.list");
    const create = calendarHint("明天下午3点安排会议");
    expect(create?.tool).toBe("calendar.create");
    expect(create?.args["title"]).toBe("明天下午3点安排会议");
    expect(calendarHint("日程")).toBeNull();
  });

  test("笔记：只有检索意图才提示，功能咨询不提示", () => {
    expect(notesHint("笔记功能怎么用")).toBeNull();
    const hit = notesHint("查一下我的笔记里有没有线性代数");
    expect(hit?.tool).toBe("note.search");
    expect(hit?.args["query"]).toBe("线性代数");
  });

  test("文件：删除 / 重命名 / 读取 / 搜索 / 列目录", () => {
    expect(fileHint("删除 src/a.txt")?.tool).toBe("delete_file");
    expect(fileHint("读取 src/main.py")?.tool).toBe("read_file");
    const mv = fileHint("把 a.txt 重命名为 b.txt");
    expect(mv?.tool).toBe("move_file");
    expect(mv?.args).toEqual({ from: "a.txt", to: "b.txt" });
    const search = fileHint("在项目里搜索 TODO");
    expect(search?.tool).toBe("search_files");
    expect(search?.args["pattern"]).toBe("TODO");
    const ls = fileHint("列出目录");
    expect(ls?.tool).toBe("list_dir");
    expect(ls?.args["path"]).toBe(".");
  });

  test("联网：检索式只提示外部信息，代码问题不误判", () => {
    const hit = webHint("搜一下 今天的新闻");
    expect(hit?.tool).toBe("web_search");
    expect(hit?.args["queries"]).toEqual(["今天的新闻"]);
    expect(webHint("看看这段代码有没有 bug")).toBeNull();
  });

  test("模拟股市：按关键词细分工具，非模拟语境不提示", () => {
    expect(stockHint("这局模拟股市的收益怎么样")?.tool).toBe("stock.brief");
    expect(stockHint("模拟盘 K线 走势")?.tool).toBe("stock.bars");
    expect(stockHint("模拟股市 预测命中率")?.tool).toBe("stock.brief");
    expect(stockHint("模拟盘 成交记录")?.tool).toBe("stock.trades");
    expect(stockHint("今天大盘怎么样")).toBeNull();
  });

  test("intentHint 按顺序命中第一个提示", () => {
    expect(intentHint("提醒我明天上午9点交作业")?.tool).toBe("set_reminder");
    expect(intentHint("删除 src/a.txt")?.tool).toBe("delete_file");
  });
});

describe("capabilityBoundary", () => {
  test("默认：清单里没有 = 当前不可用", () => {
    const out = capabilityBoundary();
    expect(out).toContain("## 能力边界（重要）");
    expect(out).toContain("当前不可用");
    expect(out).not.toContain("tool_search");
    expect(out).not.toContain("必须使用清单里的名字原文");
  });

  test("capNames 追加下划线工具名约定", () => {
    expect(capabilityBoundary(false, true)).toContain("必须使用清单里的名字原文");
  });

  test("hasHidden 时先引导 tool_search，而不是直接说不可用", () => {
    const out = capabilityBoundary(true);
    expect(out).toContain("tool_search 解锁");
    expect(out).toContain("不要直接说「不可用」");
    expect(out).not.toContain("就是当前不可用");
  });
});

describe("toolDecisionPrompt", () => {
  test("默认分类包含常驻能力与大厅（可按 hall 关闭股市）", () => {
    const out = toolDecisionPrompt();
    expect(out).toContain("## 工具选择决策表（先判断，再调用）");
    expect(out).toContain("「提醒、日程、记忆、模拟股市」");
    expect(out).toContain("```tool");
    expect(out).not.toContain("搜索不够就再调一次");
    expect(toolDecisionPrompt({ hall: false })).not.toContain("模拟股市");
  });

  test("fileReady 展开文件类与表现类能力", () => {
    const out = toolDecisionPrompt({ fileReady: true });
    expect(out).toContain("读、列、搜、写、改、删、跑命令");
    expect(out).toContain("看画面（render_check）");
    expect(out).toContain("找符号（find_symbol）");
  });

  test("只读模式按是否有沙箱说明路径写法", () => {
    expect(toolDecisionPrompt({ readOnly: true, sandbox: false }))
      .toContain("读（绝对路径）");
    expect(toolDecisionPrompt({ readOnly: true, sandbox: true }))
      .toContain("读（沙箱内相对路径 / 沙箱外绝对路径）");
  });

  test("searchReady 才点名搜索，native 与 computerOn 切换第 3 / 5 条", () => {
    const searched = toolDecisionPrompt({ searchReady: true });
    expect(searched).toContain("联网");
    expect(searched).toContain("搜索不够就再调一次");
    expect(toolDecisionPrompt({ native: true }))
      .toContain("工具调用只走原生 function calling");
    const comp = toolDecisionPrompt({ computerOn: true });
    expect(comp).toContain("操作网页 / 登录 / 点击 / 填表 / 看登录后的页面");
    expect(comp).toContain("5. 网页任务");
  });
});

describe("visualPrompt", () => {
  test("有命令执行能力时给位图与 archify 说明", () => {
    const out = visualPrompt(true);
    expect(out).toContain("## 图像与可视化输出");
    expect(out).toContain("run_command 生成到沙箱内");
    expect(out).toContain("archify");
    expect(out).not.toContain("没有命令执行能力");
  });

  test("没有命令执行能力时明确禁止假装生成", () => {
    const out = visualPrompt(false);
    expect(out).toContain("你当前没有命令执行能力");
    expect(out).toContain("archify 在非 Agent 模式下不可用");
  });
});

describe("buildAgentPrompt", () => {
  test("纯对话模式：只读工具可用（绝对路径），基本原则在最前，能力边界在决策表之前", () => {
    const out = buildAgentPrompt({});
    expect(out.startsWith("## 基本原则（所有任务都适用）")).toBe(true);
    expect(out).toContain("## 提问工具");
    expect(out).toContain("## 文件读取（对话模式，仅只读，未选择工作目录）");
    expect(out).toContain("read_file");
    expect(out).toContain("绝对路径");
    expect(out).not.toContain("没有文件 / 命令工具");
    expect(out).toContain("联网检索");
    expect(out.indexOf("## 能力边界（重要）"))
      .toBeLessThan(out.indexOf("## 工具选择决策表"));
    expect(out).not.toContain("## 文件 Agent");
  });

  test("Agent 开启但未选目录：提示绝对路径并保留只读能力", () => {
    const out = buildAgentPrompt({ agent_enabled: true });
    expect(out).toContain("## 文件读取（尚未选择工作目录）");
    expect(out).toContain("请用户点界面上的「📁」选择工作目录");
    expect(out).toContain("## 收尾（finish）");
  });

  test("只读沙箱：注入沙箱路径但明确不能写", () => {
    const out = buildAgentPrompt({ sandbox: box });
    expect(out).toContain("## 文件读取（未开启 Agent，仅只读）");
    expect(out).toContain(box);
    expect(out).toContain("不能写入 / 删除 / 移动文件");
  });

  test("Agent + 沙箱：完整说明、项目规则与目录树后置", () => {
    writeFileSync(join(box, "AGENTS.md"), "规则一：先读后改\n");
    writeFileSync(join(box, "main.py"), "print('hi')\n");
    const out = buildAgentPrompt({ agent_enabled: true, sandbox: box });
    expect(out).toContain("## 文件 Agent（沙箱：");
    expect(out).toContain("## 项目规则（AGENTS.md，必须遵守）");
    expect(out).toContain("规则一：先读后改");
    expect(out).toContain("沙箱目录树（供你判断结构）：");
    expect(out).toContain("main.py");
    expect(out).toContain("## 研究纪律");
    const treeAt = out.indexOf("沙箱目录树（供你判断结构）：");
    expect(treeAt).toBeGreaterThan(out.indexOf("## 研究纪律"));
  });

  test("deferDynamic：项目规则与目录树可从 system 拆出单独下发", () => {
    writeFileSync(join(box, "AGENTS.md"), "规则一：先读后改\n");
    writeFileSync(join(box, "main.py"), "print('hi')\n");
    const row = { agent_enabled: true, sandbox: box };
    const sys = buildAgentPrompt(row, { nativeTools: true, deferDynamic: true });
    expect(sys).not.toContain("## 项目规则（AGENTS.md，必须遵守）");
    expect(sys).not.toContain("沙箱目录树（供你判断结构）：");
    const dyn = agentDynamicParts(row, { nativeTools: true });
    expect(dyn).toContain("## 项目规则（AGENTS.md，必须遵守）");
    expect(dyn).toContain("规则一：先读后改");
    expect(dyn).toContain("main.py");
  });

  test("原生工具模式压缩工具清单并改走原生协议", () => {
    const out = buildAgentPrompt({ agent_enabled: true, sandbox: box }, { nativeTools: true });
    expect(out).toContain("工具统一通过原生 function calling 调用");
    expect(out).toContain("read_file / read_files / search_files");
    expect(out).toContain("update_plan / plan_patch");
    expect(out).not.toContain("```tool");
  });

  test("Agent 计划 / 验收总开关关闭时，提示词与工具清单一起收起", () => {
    const native = buildAgentPrompt({ agent_enabled: true, sandbox: box }, {
      nativeTools: true, planOn: false, acceptanceOn: false,
    });
    expect(native).not.toContain("update_plan");
    expect(native).not.toContain("plan_patch");
    expect(native).not.toContain("## 执行计划");
    expect(native).not.toContain("acceptance");

    const text = buildAgentPrompt({ agent_enabled: true, sandbox: box }, {
      planOn: false, acceptanceOn: false,
    });
    expect(text).not.toContain("- update_plan");
    expect(text).not.toContain("- plan_patch");
    expect(text).not.toContain("- acceptance");
    expect(text).not.toContain("## 执行计划");
  });

  test("提示词与 TS schema 同口径：不出现 meta 工具名与 tool_search", () => {
    const out = buildAgentPrompt({ agent_enabled: true, sandbox: box }, { nativeTools: true });
    expect(out).not.toContain("read(action=");
    expect(out).not.toContain("web(action=");
    expect(out).not.toContain("plan(action=");
    expect(out).not.toContain("tool_search");
    expect(out).not.toContain("## 工具名约定");
  });

  test("只读沙箱 + 搜索就绪：明确可用 web_search", () => {
    const out = buildAgentPrompt({ sandbox: box }, { nativeTools: true, searchReady: true });
    expect(out).toContain("## 联网搜索（工具：web_search）");
    expect(out).toContain("web_search");
    expect(out).toContain("联网");
    expect(out).not.toContain("你**不能**联网检索");
    // 只读模式没有 update_plan 的 schema，计划纪律不注入；set_reminder 不依赖沙箱，仍然可用
    expect(out).not.toContain("## 执行计划");
    expect(out).toContain("## 定时提醒与日程");
    expect(out).toContain("set_reminder");
  });

  test("工具组：关键词挂载、utility 常驻、tool_search 目录同口径", () => {
    expect(groupsForText("帮我看看这个页面截图")).toContain("visual");
    expect(groupsForText("这段音频的响度")).toEqual(["audio"]);
    const hidden = hiddenToolNames("写个接口");
    expect(hidden.has("render_check")).toBe(true);
    expect(hidden.has("set_reminder")).toBe(false); // utility 常驻
    const out = buildAgentPrompt({ agent_enabled: true, sandbox: box }, {
      nativeTools: true, hidden,
    });
    expect(out).toContain("tool_search");
    expect(out).toContain("未挂载的工具组");
    expect(out).toContain("visual");
    expect(out).toContain("tool_search 解锁");
    // 解锁后该组不再出现在「未挂载」清单里
    const unlocked = hiddenToolNames("写个接口", ["visual"]);
    expect(unlocked.has("render_check")).toBe(false);
    // 低频组默认隐藏：lsp / explore_jobs / output 不进 schema，关键词命中才挂载
    expect(hidden.has("lsp_diagnostics")).toBe(true);
    expect(hidden.has("explore_status")).toBe(true);
    expect(hidden.has("doc_create")).toBe(true);
    expect(hiddenToolNames("跑一下 pyright 类型检查").has("lsp_diagnostics")).toBe(false);
    expect(hiddenToolNames("发布网站").has("deploy_site")).toBe(false);
  });

  test("searchToolGroups：组名 / 关键词 / 未命中返回目录", () => {
    expect(searchToolGroups("", "diagram").groups).toEqual(["diagram"]);
    expect(searchToolGroups("架构图", "").groups).toContain("diagram");
    expect(searchToolGroups("音效", "").groups).toContain("audio");
    const miss = searchToolGroups("完全不相干的词", "");
    expect(miss.groups).toEqual([]);
    expect(miss.text).toContain("没有匹配的工具组");
  });
});

describe("工具名口径", () => {
  test("意图提示：原生模式转下划线，文本协议保留点号", () => {
    const hint = stockHint("这局模拟股市的收益怎么样");
    expect(hint?.tool).toBe("stock.brief");
    expect(intentHintPrompt(hint, true)).toContain("`stock_brief`");
    expect(intentHintPrompt(hint, true)).not.toContain("stock.brief");
    expect(intentHintPrompt(hint)).toContain("`stock.brief`");
  });

  test("场景模板使用下划线能力名", () => {
    expect(scenePrompt("office")).toContain("calendar_create");
    expect(scenePrompt("office")).toContain("task_create");
    expect(scenePrompt("life")).toContain("calendar_create");
    expect(scenePrompt("study")).not.toContain("task.create");
  });

  test("原生 Agent 提示的能力段不出现点号名", () => {
    const out = buildAgentPrompt({ agent_enabled: true, sandbox: box }, { nativeTools: true });
    expect(out).not.toContain("stock.brief");
    expect(out).not.toContain("stock.state");
    expect(out).not.toContain("stock_brief");
    expect(capToolName("stock.brief", true)).toBe("stock_brief");
    expect(capToolName("stock.brief")).toBe("stock.brief");
  });

  test("工具清单按 registry 补全：手写清单漏掉的工具也会出现", () => {
    const native = buildAgentPrompt({ agent_enabled: true, sandbox: box }, { nativeTools: true });
    expect(native).toContain("list_steps");
    expect(native).toContain("git_commit");
    const text = buildAgentPrompt({ agent_enabled: true, sandbox: box });
    expect(text).toContain("补充工具（按 schema 自动补全）");
    expect(text).toContain("list_steps");
    expect(text).toContain("undo_step");
  });

  test("作业纪律只注入一次，ASK 不再重复卡住判定", () => {
    const out = buildAgentPrompt({});
    expect(out.match(/## 作业纪律/g)?.length).toBe(1);
    expect(out).toContain("完成声明以工具结果为准");
    expect(out).not.toContain("卡住的判定");
  });

  test("执行计划提示词：结果先行、可验证、风险预案、活文档", () => {
    const out = buildAgentPrompt({ agent_enabled: true, sandbox: box }, { nativeTools: true });
    const start = out.indexOf("## 执行计划");
    const end = out.indexOf("## 收尾（finish）");
    const plan = out.slice(start, end > start ? end : undefined);
    expect(plan).toContain("done_when");
    expect(plan).toContain("可观察证据");
    expect(plan).toContain("verify");
    expect(plan).toContain("pre-mortem");
    expect(plan).toContain("blocked");
    expect(plan).toContain("retro");
    expect(plan).toContain("plan_patch");
  });

  test("提示词契约版本与固定段预算", () => {
    expect(PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}/);
    const chat = buildAgentPrompt({});
    const readOnly = buildAgentPrompt({ sandbox: box });
    const native = buildAgentPrompt({ agent_enabled: true, sandbox: box }, { nativeTools: true });
    const text = buildAgentPrompt({ agent_enabled: true, sandbox: box });
    // 固定段预算：超过说明又出现了重复段落或不必要的常驻说明
    expect(chat.length).toBeLessThan(9000);
    expect(readOnly.length).toBeLessThan(9500);
    expect(native.length).toBeLessThan(12000);
    expect(text.length).toBeLessThan(24000);
    // 模式段互斥：纯对话 / 只读不应出现 Agent 专属章节
    expect(chat).not.toContain("## 文件 Agent");
    expect(readOnly).not.toContain("## 文件 Agent");
    expect(readOnly).not.toContain("## 执行计划");
    expect(native).toContain("## 文件 Agent");
    expect(native).toContain("## 执行计划");
    expect(native).toContain("## 收尾（finish）");
    // 提问工具与 Agent 解耦：四种模式都必须有
    expect(chat).toContain("## 提问工具");
    expect(readOnly).toContain("## 提问工具");
    expect(native).toContain("## 提问工具");
    expect(text).toContain("## 提问工具");
  });

  test("工具协议只出现一次，任务清单只给名称", () => {
    const native = buildAgentPrompt({ agent_enabled: true, sandbox: box }, { nativeTools: true });
    const text = buildAgentPrompt({ agent_enabled: true, sandbox: box });
    expect(native.match(/工具统一通过原生 function calling 调用/g)?.length).toBe(1);
    expect(text.match(/在回复\*\*末尾\*\*追加一个/g)?.length).toBe(1);
    expect(native).toContain("任务步骤专用");
    expect(native).toContain("llm.generate");
    expect(native).not.toContain("用聊天模型生成一段文本");
  });
});

describe("sessionToolUnlocked 会话级工具解锁", () => {
  test("保留历史已解锁组，只并入本轮关键词命中的组", () => {
    expect(sessionToolUnlocked(["visual"], "普通文本", true)).toEqual(["visual"]);
    expect(sessionToolUnlocked(["visual"], "提醒我明早八点", true)).toEqual(["visual", "utility"]);
  });

  test("allowText=false（工具关闭）时只保留历史已解锁组", () => {
    expect(sessionToolUnlocked(["visual"], "提醒我", false)).toEqual(["visual"]);
  });

  test("去重并过滤空值", () => {
    expect(sessionToolUnlocked(["visual", "visual", " "], "提醒", true)).toEqual(["visual", "utility"]);
  });
});
