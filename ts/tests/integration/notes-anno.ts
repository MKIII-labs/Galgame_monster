/**
 * 笔记批注 + 对话摘录接口验证（TS 单侧）：
 * /api/notes/anno/{list,save,delete}、/api/notes/{capture,captures}。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/notes-anno.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "notes-anno-token";
const SID = "s_notes_anno";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-notes-anno-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "notes"), { recursive: true });

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

write("config.json", { chat_context_limit: 128000, hybrid_mode: "off" });
write("user_profile.json", { rules: [] });

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: { ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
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
    const m = /serving (\d+)/.exec(buf);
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

async function post(base: string, path: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function itemsOf(res: Dict): Dict[] {
  return (Array.isArray(res["items"]) ? res["items"] : []) as Dict[];
}

function localToday(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  const note = "__gmt_note.md";

  const created = await post(base, "/api/notes/new", { path: note });
  check("新建笔记", created["ok"] === true, JSON.stringify(created));
  await post(base, "/api/notes/save", { path: note, content: "第一行\n第二行\n" });

  // ---- 批注 ----
  const saved = await post(base, "/api/notes/anno/save", {
    path: note, quote: "第一行", comment: "我的想法", nth: 2, prefix: "前", suffix: "后",
  });
  const savedItems = itemsOf(saved);
  const first = savedItems[0] ?? {};
  const aid = String(saved["id"] ?? "");
  check("保存批注", saved["ok"] === true && Boolean(aid) && savedItems.length === 1
    && first["kind"] === "note" && first["quote"] === "第一行"
    && first["comment"] === "我的想法" && first["nth"] === 2
    && Number(first["created"] ?? 0) > 0, JSON.stringify(saved));

  const updated = await post(base, "/api/notes/anno/save", {
    path: note, id: aid, quote: "第一行", comment: "改过的想法", nth: 2,
  });
  const updItems = itemsOf(updated);
  check("更新批注不新增", updated["ok"] === true && updated["id"] === aid
    && updItems.length === 1 && updItems[0]?.["comment"] === "改过的想法",
    JSON.stringify(updated));

  const qa = await post(base, "/api/notes/anno/save", {
    path: note, quote: "第二行", question: "为什么", answer: "因为",
  });
  const qaItems = itemsOf(qa);
  const qaItem = qaItems.find((x) => x["id"] === qa["id"]) ?? {};
  check("划词问答 kind=qa", qa["ok"] === true && qaItem["kind"] === "qa"
    && qaItem["question"] === "为什么" && qaItem["answer"] === "因为"
    && qaItem["comment"] === "问：为什么\n\n答：因为", JSON.stringify(qa));

  const list = await post(base, "/api/notes/anno/list", { path: note });
  check("批注列表", list["ok"] === true && itemsOf(list).length === 2
    && itemsOf(list)[0]?.["id"] === aid, JSON.stringify(list));

  const badList = await post(base, "/api/notes/anno/list", { path: "../escape.md" });
  check("非法路径列表为空", badList["ok"] === true && itemsOf(badList).length === 0,
    JSON.stringify(badList));

  const empty = await post(base, "/api/notes/anno/save", { path: note, quote: "", comment: "" });
  check("空批注 400", empty["__status"] === 400
    && empty["error"] === "批注内容不能为空", JSON.stringify(empty));

  const badPath = await post(base, "/api/notes/anno/save", {
    path: "../escape.md", quote: "x", comment: "y",
  });
  check("非法路径保存 400", badPath["__status"] === 400, JSON.stringify(badPath));

  const del = await post(base, "/api/notes/anno/delete", { path: note, id: aid });
  check("删除批注", del["ok"] === true && itemsOf(del).length === 1
    && itemsOf(del)[0]?.["id"] === qa["id"], JSON.stringify(del));

  // ---- 对话摘录 ----
  const captureBody = {
    text: "甲\n乙", role: "user", msg_index: 3, session_id: SID,
    target: "new", title: "对话收集", note: "我的想法", session_title: "会话标题",
  };
  const cap = await post(base, "/api/notes/capture", captureBody);
  check("摘录到新笔记", cap["ok"] === true && cap["deduped"] === false
    && cap["path"] === "对话收集.md" && cap["title"] === "对话收集"
    && Array.isArray(cap["tree"]) && Boolean(cap["graph"]), JSON.stringify(cap));

  const got = await post(base, "/api/notes/get", { path: "对话收集.md" });
  const body = String(got["content"] ?? "");
  check("摘录内容写入", got["ok"] === true && body.includes("## 对话摘录")
    && body.includes("> 甲") && body.includes("> 乙")
    && body.includes("来源：我的提问 · #3 · 《会话标题》")
    && body.includes("[回到对话 #3](/__gm/chat?session=" + SID + "&msg=3)")
    && body.includes("我的想法：我的想法"), body.slice(0, 300));

  const caps = await post(base, "/api/notes/captures", { session_id: SID });
  const capItems = itemsOf(caps);
  check("会话摘录列表", caps["ok"] === true && capItems.length === 1
    && capItems[0]?.["note_path"] === "对话收集.md"
    && capItems[0]?.["quote"] === "甲\n乙"
    && capItems[0]?.["msg_index"] === 3, JSON.stringify(caps));

  const noSid = await post(base, "/api/notes/captures", {});
  check("空会话摘录为空", noSid["ok"] === true && itemsOf(noSid).length === 0,
    JSON.stringify(noSid));

  const dedupeBody = { text: "甲\n乙", role: "user", msg_index: 3, session_id: SID };
  const inboxFirst = await post(base, "/api/notes/capture", dedupeBody);
  check("收件箱首次写入", inboxFirst["ok"] === true && inboxFirst["deduped"] === false,
    JSON.stringify(inboxFirst));
  const capAgain = await post(base, "/api/notes/capture", dedupeBody);
  check("相同内容去重", capAgain["ok"] === true && capAgain["deduped"] === true
    && capAgain["path"] === inboxFirst["path"], JSON.stringify(capAgain));

  const inbox = await post(base, "/api/notes/capture", {
    text: "丙", role: "ai", msg_index: 4, session_id: SID,
  });
  const inboxPath = `学习收件箱/${localToday()}.md`;
  check("默认进收件箱", inbox["ok"] === true && inbox["path"] === inboxPath,
    JSON.stringify({ got: inbox["path"], want: inboxPath }));

  const inboxGet = await post(base, "/api/notes/get", { path: inboxPath });
  const inboxBody = String(inboxGet["content"] ?? "");
  check("收件箱文件", inboxGet["ok"] === true
    && inboxBody.startsWith(`# ${localToday()} 学习收件箱`)
    && inboxBody.includes("来源：AI 回复 · #4"), inboxBody.slice(0, 200));

  const caps2 = await post(base, "/api/notes/captures", { session_id: SID });
  check("摘录累计三条", itemsOf(caps2).length === 3, JSON.stringify(caps2));

  const cur = await post(base, "/api/notes/capture", {
    text: "丁", role: "user", msg_index: 5, session_id: SID,
    target: "current", path: note,
  });
  check("摘录到当前笔记", cur["ok"] === true && cur["path"] === note, JSON.stringify(cur));
  const curGet = await post(base, "/api/notes/get", { path: note });
  check("当前笔记追加", String(curGet["content"] ?? "").includes("## 对话摘录")
    && String(curGet["content"] ?? "").includes("> 丁"), String(curGet["content"]).slice(-200));

  // 整段记入：保留 Markdown 结构（标题 / 列表），不再逐行加 "> "
  const wholeCap = await post(base, "/api/notes/capture", {
    text: "# 小节\n\n- 甲\n- 乙", role: "ai", msg_index: 6, session_id: SID,
    whole: true, target: "new", title: "整段摘录",
  });
  check("整段记入新笔记", wholeCap["ok"] === true, JSON.stringify(wholeCap));
  const wholeGet = await post(base, "/api/notes/get", { path: "整段摘录.md" });
  const wholeBody = String(wholeGet["content"] ?? "");
  check("整段保留 Markdown 且不逐行引用",
    wholeBody.includes("## 对话摘录") && wholeBody.includes("### 小节")
      && !wholeBody.includes("> #") && !wholeBody.includes("> -"),
    wholeBody.slice(0, 300));

  // 问答对：with_question 只影响来源行标注
  const paired = await post(base, "/api/notes/capture", {
    text: "问：什么是导数？\n\n答：瞬时变化率。", role: "ai", msg_index: 7,
    session_id: SID, with_question: true, target: "new", title: "问答对",
  });
  check("问答对写入", paired["ok"] === true, JSON.stringify(paired));
  const pairedGet = await post(base, "/api/notes/get", { path: "问答对.md" });
  check("问答对来源标注", String(pairedGet["content"] ?? "").includes("#7（含提问）"),
    String(pairedGet["content"] ?? "").slice(0, 200));

  // 同一条消息再次记入同一篇笔记：原地更新，不追加重复块
  const up1 = await post(base, "/api/notes/capture", {
    text: "初稿", role: "ai", msg_index: 8, session_id: SID,
    whole: true, target: "new", title: "可更新",
  });
  const up2 = await post(base, "/api/notes/capture", {
    text: "完整版内容", role: "ai", msg_index: 8, session_id: SID,
    whole: true, target: "current", path: "可更新.md",
  });
  check("同一消息再次记入返回 updated", up1["ok"] === true && up2["ok"] === true
    && up2["updated"] === true && up2["deduped"] === false, JSON.stringify(up2));
  const upGet = await post(base, "/api/notes/get", { path: "可更新.md" });
  const upBody = String(upGet["content"] ?? "");
  check("原地更新只保留一个摘录块",
    upBody.includes("完整版内容") && !upBody.includes("初稿")
      && (upBody.match(/## 对话摘录/g) || []).length === 1
      && (upBody.match(/来源：AI 回复 · #8/g) || []).length === 1,
    upBody.slice(0, 400));

  // 超长内容按 3 万字截断（不再静默停在 1.2 万）
  const longText = "A".repeat(31000);
  await post(base, "/api/notes/capture", {
    text: longText, role: "user", msg_index: 9, session_id: SID,
    whole: true, target: "new", title: "长文",
  });
  const longGet = await post(base, "/api/notes/get", { path: "长文.md" });
  const longBody = String(longGet["content"] ?? "");
  check("长内容截断到 3 万字", longBody.length > 29000 && longBody.length < 30600,
    String(longBody.length));

  const curMiss = await post(base, "/api/notes/capture", {
    text: "戊", target: "current", path: "不存在.md",
  });
  check("当前笔记不存在 400", curMiss["__status"] === 400
    && curMiss["error"] === "当前笔记不存在", JSON.stringify(curMiss));

  const emptyText = await post(base, "/api/notes/capture", { text: "   " });
  check("空内容 400", emptyText["__status"] === 400
    && emptyText["error"] === "内容为空", JSON.stringify(emptyText));

  const dupNew = await post(base, "/api/notes/capture", {
    text: "己", target: "new", title: "对话收集",
  });
  check("新建同名 400", dupNew["__status"] === 400
    && dupNew["error"] === "同名笔记已存在", JSON.stringify(dupNew));

  const noTitle = await post(base, "/api/notes/capture", {
    text: "庚", target: "new", title: "///",
  });
  check("缺标题 400", noTitle["__status"] === 400
    && noTitle["error"] === "请填写笔记标题", JSON.stringify(noTitle));

  // 新建笔记时指定文件夹（分类）
  await post(base, "/api/notes/folder/new", { path: "分类/数学" });
  const inDir = await post(base, "/api/notes/capture", {
    text: "辛", role: "ai", msg_index: 10, session_id: SID,
    whole: true, target: "new", title: "指定目录笔记", dir: "分类/数学",
  });
  check("新建笔记指定文件夹", inDir["ok"] === true
    && inDir["path"] === "分类/数学/指定目录笔记.md", JSON.stringify(inDir));
  const inDirGet = await post(base, "/api/notes/get", { path: "分类/数学/指定目录笔记.md" });
  check("指定文件夹内容写入", inDirGet["ok"] === true
    && String(inDirGet["content"] ?? "").includes("辛"), JSON.stringify(inDirGet));
  const badDir = await post(base, "/api/notes/capture", {
    text: "壬", target: "new", title: "越界目录", dir: "../escape",
  });
  check("新建笔记非法目录 400", badDir["__status"] === 400
    && badDir["error"] === "目标目录不合法", JSON.stringify(badDir));

  if (failures.length) {
    console.log("FAIL notes-anno");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   notes-anno");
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
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
