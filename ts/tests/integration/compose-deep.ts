/**
 * 输入优化（/api/compose）深度具体化：风格路由、主模型选择、二次具体化。
 *
 * 用本地 mock 模型服务，不访问外网：
 *   - deep 必须走主模型，即使 hybrid_mode=light；
 *   - style=trae 只包含单段扩写规则，style=task 只包含五问任务单；
 *   - auto 使用 trae 规则（可被模型改成 clarify）；
 *   - light 类动作（polish）仍按 hybrid_mode=light 走轻量模型；
 *   - 坏 JSON 会修复一次；修复仍失败时返回错误，不把 JSON 片段当正文。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/compose-deep.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "compose-deep-token";
const TMP = mkdtempSync(resolve(tmpdir(), "gm-compose-deep-"));
const DATA = resolve(TMP, "data");
mkdirSync(DATA, { recursive: true });

interface Seen {
  model: string;
  path: string;
  prompt: string;
}
const seen: Seen[] = [];

const mock = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    let body: Dict = {};
    try {
      body = (await req.json()) as Dict;
    } catch {
      body = {};
    }
    const messages = (body["messages"] as Dict[]) ?? [];
    const prompt = String(messages[0]?.["content"] ?? "");
    seen.push({ model: String(body["model"] ?? ""), path: url.pathname, prompt });
    if (prompt.includes("质量评审")) {
      const optimized = String(prompt.split("<optimized>").pop() ?? "");
      const act = optimized.includes("结果里必须包含什么：可用") ? 3 : 4;
      return Response.json({
        choices: [{ message: { content: JSON.stringify({
          goal_preserved: 4, factual_grounding: 4, actionability: act,
          structure: 4, voice: 4, clarification_fit: 4, reason: "ok",
        }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });
    }
    const userPart = prompt.includes("用户的指令：")
      ? String(prompt.split("用户的指令：").pop() ?? "").trim() : "";
    const agg = prompt.includes("激进扩写");
    const style = prompt.includes("本次固定使用 task 风格") ? "task"
      : (userPart === "帮我看看这个" && !agg ? "clarify" : "trae");
    // 双候选：高温度那版故意写得不可执行，用评审验证确实选了另一版
    const weak = Number(body["temperature"]) >= 0.5;
    const bad = prompt.includes("坏JSON失败")
      || (prompt.includes("坏JSON兜底") && !prompt.includes("JSON 修复器"));
    if (bad) {
      return Response.json({
        choices: [{ message: { content: '{"style":"trae","text":"未闭合' } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });
    }
    const traeText = "目标：研究机制到底怎么实现\n\n范围：只读代码，不改文件\n\n"
      + "交付：机制说明 + 关键调用链\n\n验收：能指出入口与数据流";
    const taskText = "1. 我要完成什么：修改登录页面\n2. 给谁用：登录用户\n"
      + "3. 结果里必须包含什么：按钮可点击，点击后跳转首页\n4. 有什么限制：不要改后端\n"
      + "5. 希望输出成什么形式：补丁";
    const weakTaskText = "1. 我要完成什么：修改登录页面\n2. 给谁用：登录用户\n"
      + "3. 结果里必须包含什么：可用\n4. 有什么限制：不要改后端\n"
      + "5. 希望输出成什么形式：补丁";
    const aggressiveText = "实现完整的数据导出功能，覆盖导出入口、格式选择与结果反馈。具体要求如下：\n"
      + "1. 导出入口：在列表页提供导出按钮，点击后弹出导出格式选择。\n"
      + "2. 结果反馈：导出中显示加载状态并禁用重复点击，完成提示成功并支持下载。\n"
      + "3. 测试要求：覆盖正常导出、空数据、导出失败与重复点击场景。";
    const content = JSON.stringify({
      style, intent: "提问",
      text: style === "clarify" ? "请补充：\n1. 要查看的内容是什么？\n2. 希望我做什么（解释 / 修改 / 给方案）？"
        : (style === "task" ? (weak ? weakTaskText : taskText) : (agg ? aggressiveText : traeText)),
      assumptions: [], gaps: style === "clarify" ? ["缺少具体内容", "缺少操作方向"] : [],
      rubric: {
        goal_preserved: 4, factual_grounding: 4, actionability: 4,
        structure: 4, voice: 3, clarification_fit: 4,
      },
    });
    return Response.json({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    });
  },
});

const base = `http://127.0.0.1:${mock.port}`;
function write(rel: string, obj: unknown): void {
  const p = resolve(DATA, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}
write("config.json", {
  chat_api_key: "main-key",
  chat_url: `${base}/v1/chat/completions`,
  chat_model: "main-model",
  light_api_key: "light-key",
  light_url: `${base}/light/v1/chat/completions`,
  light_model: "light-model",
  hybrid_mode: "light",
  compose_judge: true,
  compose_candidates: 2,
});
write("user_profile.json", { rules: [] });

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: { ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: DATA },
  stdout: "pipe",
  stderr: "inherit",
});

async function waitPort(): Promise<number> {
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const m = /\[ts\] serving (\d+)/.exec(buf);
    if (m) {
      reader.releaseLock();
      return Number(m[1]);
    }
  }
  throw new Error(`server 未就绪：\n${buf}`);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function compose(baseUrl: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${baseUrl}/api/compose`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return await res.json() as Dict;
}

function last(): Seen {
  // 独立评审 / 质量修复也是请求；断言提示词时要跳过它们。
  for (let i = seen.length - 1; i >= 0; i -= 1) {
    const p = seen[i].prompt;
    if (!p.includes("质量评审") && !p.includes("未通过独立评审")) return seen[i];
  }
  return seen[seen.length - 1];
}

async function main(): Promise<void> {
  const port = await waitPort();
  const url = `http://127.0.0.1:${port}`;

  const trae = await compose(url, {
    text: "研究一下这个机制到底怎么做的", action: "deep", style: "trae",
  });
  check("trae 风格返回 style", trae["ok"] === true && trae["style"] === "trae",
    JSON.stringify(trae));
  check("trae 风格走主模型", last().model === "main-model",
    `model=${last().model} path=${last().path}`);
  check("trae 风格只含扩写规则",
    last().prompt.includes("本次固定使用 trae 风格")
    && last().prompt.includes("提示词优化器")
    && !last().prompt.includes("我要完成什么"), last().prompt.slice(0, 120));

  const beforeTask = seen.length;
  const task = await compose(url, {
    text: "帮我改一下那个登录页面", action: "deep", style: "task",
  });
  check("task 风格返回 style", task["ok"] === true && task["style"] === "task",
    JSON.stringify(task));
  const taskGens = seen.slice(beforeTask)
    .filter((s) => s.prompt.includes("需求具体化器") && !s.prompt.includes("未通过独立评审"));
  check("双候选：同一输入生成两版", taskGens.length === 2, `calls=${taskGens.length}`);
  check("双候选：选可执行性更高的一版",
    String(task["text"]).includes("点击后跳转首页") && !String(task["text"]).includes("：可用"),
    JSON.stringify(task["text"]));
  check("task 风格走主模型", last().model === "main-model",
    `model=${last().model} path=${last().path}`);
  check("task 风格只含五问规则",
    last().prompt.includes("本次固定使用 task 风格")
    && last().prompt.includes("我要完成什么")
    && !last().prompt.includes("提示词优化器"), last().prompt.slice(0, 120));

  const auto = await compose(url, {
    text: "研究一下 RAG 的实现机制", action: "deep",
  });
  check("auto 使用自适应扩写规则",
    last().prompt.includes("按相同编号与顺序逐条扩写")
    && last().prompt.includes("style=\"clarify\"")
    && !last().prompt.includes("我要完成什么"), last().prompt.slice(0, 200));
  check("auto 接受模型返回的 style", auto["style"] === "trae", JSON.stringify(auto));

  const vague = await compose(url, { text: "帮我看看这个", action: "deep" });
  check("泛化输入返回澄清而不扩写",
    vague["ok"] === true && vague["style"] === "clarify"
    && String(vague["text"]).includes("请补充"), JSON.stringify(vague));

  // 用户在澄清预览里点「跳过补充，直接扩写」：模型第一版仍给问题时，服务端强制重写。
  const forced = await compose(url, {
    text: "帮我看看这个", action: "deep", style: "trae", force_rewrite: true,
  });
  check("跳过澄清：模型先给问题也会被强制改为 Trae",
    forced["ok"] === true && forced["style"] === "trae"
    && forced["force_attempted"] === true && forced["force_rewrite"] === true
    && forced["force_failed"] === false,
    JSON.stringify(forced));

  // Trae 扩写按钮：short 输入也直接走激进扩写，不澄清，返回「总述 + 编号要求清单」。
  const aggressive = await compose(url, {
    text: "帮我写个登录功能", action: "deep", style: "trae", aggressive: true,
  });
  check("Trae 激进扩写：不澄清、返回编号需求清单",
    aggressive["ok"] === true && aggressive["style"] === "trae"
    && aggressive["aggressive"] === true
    && last().prompt.includes("激进扩写")
    && last().prompt.includes("具体要求如下")
    && String(aggressive["text"]).includes("具体要求如下")
    && String(aggressive["text"]).includes("测试要求："),
    JSON.stringify(aggressive));

  const structure = await compose(url, {
    text: "这次针对这个显示结构研究后做一次更新和优化，主要目的是让信息结构更清晰，"
      + "现在的优化后都堆成一坨，非常不适合观看",
    action: "deep", style: "trae",
  });
  check("显示结构任务使用 8 段任务单并给设计结论",
    structure["ok"] === true
    && last().prompt.includes("对象与入口")
    && last().prompt.includes("诊断与目标")
    && last().prompt.includes("方案要点")
    && last().prompt.includes("不懂设计")
    && last().prompt.includes("不要从工作区"),
    last().prompt.slice(0, 200));

  check("deep 返回链路 pipeline",
    trae["pipeline"] === "v2", JSON.stringify(trae["pipeline"]));
  check("澄清返回可逐条回答的问题",
    Array.isArray(vague["questions"]) && (vague["questions"] as string[]).length === 2,
    JSON.stringify(vague["questions"]));

  const dTrae = trae["decision"] as Dict | undefined;
  const dTask = task["decision"] as Dict | undefined;
  const dVague = vague["decision"] as Dict | undefined;
  check("v2 契约：version 与 decision",
    trae["version"] === 2 && dTrae?.["mode"] === "rewrite" && dTrae?.["domain"] === "research"
    && dTask?.["mode"] === "brief" && dVague?.["mode"] === "clarify",
    JSON.stringify({ trae: dTrae, task: dTask, vague: dVague }));

  const polish = await compose(url, { text: "改一下那个发送的东西", action: "polish" });
  check("轻改仍按 hybrid_mode=light 走轻量模型",
    polish["ok"] === true && last().model === "light-model"
    && last().path.includes("/light/"), `model=${last().model} path=${last().path}`);
  check("轻改提示词使用轻量约束",
    last().prompt.includes("轻改") && last().prompt.includes("1.6 倍"),
    last().prompt.slice(0, 200));

  const lightCtx = await compose(url, {
    text: "把这个按钮改一下", action: "polish",
    context: { active_file: "web/settings.js" },
  });
  check("轻改指代不明时带最小事实",
    lightCtx["ok"] === true && last().prompt.includes("<facts>")
    && last().prompt.includes("web/settings.js") && last().model === "light-model",
    last().prompt.slice(0, 260));

  const refine = await compose(url, {
    text: "第一版", action: "deep", style: "trae", refine: true,
  });
  check("第二遍保留风格并标记第二遍",
    refine["style"] === "trae"
    && last().prompt.includes("第二遍")
    && last().prompt.includes("本次固定使用 trae 风格"),
    `style=${String(refine["style"])} second=${last().prompt.includes("第二遍")} `
    + `trae=${last().prompt.includes("本次固定使用 trae 风格")} resp=${JSON.stringify(refine)}`);

  check("deep 返回 rubric 而不是自评分",
    Boolean(trae["rubric"]) && typeof trae["rubric"] === "object"
    && trae["score_before"] === 0 && typeof trae["score_after"] === "number",
    JSON.stringify({ rubric: trae["rubric"], score: trae["score_after"] }));

  check("deep 返回变更摘要与提示词版本",
    trae["prompt_version"] === "compose-2026-12-21-p11"
    && Boolean(trae["changes"]) && Number((trae["changes"] as Dict)["added"]) > 0,
    JSON.stringify({ v: trae["prompt_version"], c: trae["changes"] }));

  const fb = await fetch(`${url}/api/compose/feedback`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({
      event: "apply", action: "deep", style: "trae", pass: 1,
      prompt_version: "compose-2026-12-21-p11",
    }),
  });
  const fbJson = await fb.json() as Dict;
  check("反馈接口写入成功", fbJson["ok"] === true, JSON.stringify(fbJson));

  const stats = await fetch(`${url}/api/compose/feedback/stats`, {
    headers: { "X-Auth-Token": TOKEN },
  });
  const statsJson = await stats.json() as Dict;
  check("反馈统计聚合事件与链路",
    statsJson["ok"] === true && Number(statsJson["total"]) >= 1
    && Number((statsJson["by_event"] as Dict)?.["apply"]) >= 1,
    JSON.stringify(statsJson));

  const repaired = await compose(url, {
    text: "修复登录页按钮点击无响应的问题（坏JSON兜底）", action: "deep",
  });
  check("坏 JSON 修复一次后可用",
    repaired["ok"] === true && String(repaired["text"]).includes("目标"),
    JSON.stringify(repaired));

  const failed = await compose(url, {
    text: "修复登录页按钮点击无响应的问题（坏JSON失败）", action: "deep",
  });
  check("修复仍失败时不返回 JSON 片段",
    failed["ok"] === false && !failed["text"] && failed["error"] === "bad_output",
    JSON.stringify(failed));

  if (failures.length) {
    console.log("FAIL compose-deep");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   compose-deep（契约 / 风格 / 修复 / 反馈）");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
  try {
    mock.stop(true);
  } catch {
    /* ignore */
  }
  try {
    rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
