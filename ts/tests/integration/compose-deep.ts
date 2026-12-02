/**
 * 输入优化（/api/compose）深度具体化：风格路由、主模型选择、二次具体化。
 *
 * 用本地 mock 模型服务，不访问外网：
 *   - deep 必须走主模型，即使 hybrid_mode=light；
 *   - style=trae 只包含单段扩写规则，style=task 只包含五问任务单；
 *   - auto 同时给出两套规则；
 *   - light 类动作（polish）仍按 hybrid_mode=light 走轻量模型。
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
    const userPart = prompt.includes("用户的指令：")
      ? String(prompt.split("用户的指令：").pop() ?? "").trim() : "";
    const style = prompt.includes("本次固定使用 task 风格") ? "task"
      : (userPart === "帮我看看这个" ? "clarify" : "trae");
    const content = JSON.stringify({
      style, intent: "提问", score_before: 40, score_after: 86,
      text: style === "clarify" ? "请补充要查看的内容，并说明希望我做什么。" : "优化后的指令",
      assumptions: [], gaps: style === "clarify" ? ["缺少具体内容", "缺少操作方向"] : [],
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

  const task = await compose(url, {
    text: "帮我改一下那个登录页面", action: "deep", style: "task",
  });
  check("task 风格返回 style", task["ok"] === true && task["style"] === "task",
    JSON.stringify(task));
  check("task 风格走主模型", last().model === "main-model",
    `model=${last().model} path=${last().path}`);
  check("task 风格只含五问规则",
    last().prompt.includes("本次固定使用 task 风格")
    && last().prompt.includes("我要完成什么")
    && !last().prompt.includes("提示词优化器"), last().prompt.slice(0, 120));

  const auto = await compose(url, {
    text: "研究一下这个机制", action: "deep",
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

  const polish = await compose(url, { text: "改一下那个发送的东西", action: "polish" });
  check("轻改仍按 hybrid_mode=light 走轻量模型",
    polish["ok"] === true && last().model === "light-model"
    && last().path.includes("/light/"), `model=${last().model} path=${last().path}`);

  const refine = await compose(url, {
    text: "第一版", action: "deep", style: "trae", refine: true,
  });
  check("第二遍保留风格并标记第二遍",
    refine["style"] === "trae"
    && last().prompt.includes("第二遍")
    && last().prompt.includes("本次固定使用 trae 风格"),
    `style=${String(refine["style"])} second=${last().prompt.includes("第二遍")} `
    + `trae=${last().prompt.includes("本次固定使用 trae 风格")} resp=${JSON.stringify(refine)}`);

  if (failures.length) {
    console.log("FAIL compose-deep");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   compose-deep（6 个场景）");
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
