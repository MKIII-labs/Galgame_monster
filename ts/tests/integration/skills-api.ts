/**
 * Skill 管理接口验证（TS 单侧）：/api/skills 的 list / save / delete / toggle /
 * lint / trigger / 参考文件 / 导入导出。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/skills-api.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { unzipSync } from "fflate";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "skills-api-token";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-skills-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });

const PRESETS = ["asset-pipeline", "code-review", "coding-discipline", "commit-pr",
  "computer-use", "data-analysis", "de-ai-flavor", "debug-helper", "decision-compare", "doc-digest",
  "html-report", "in-your-own-words", "note-for-learning", "read-before-write", "reframe",
  "repo-onboarding", "safe-refactor", "security-review", "study-coach", "translate", "verify-first",
  "visual-restore", "workflow-orchestrator"];

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000,
  skills_seeded: true,
  skills_seeded_ids: PRESETS,
}), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");

const SKILL_TEXT = [
  "---",
  "name: 我的技能",
  "description: 当用户需要整理会议要点时使用",
  "keywords: 会议, 纪要",
  "when_not: 写代码, 查资料",
  "---",
  "",
  "# 我的技能",
  "",
  "## 何时用",
  "",
  "- 会后整理",
  "",
  "## 不适用",
  "",
  "- 代码任务",
  "",
  "## 核心步骤",
  "",
  "1. 收集",
  "",
  "## 输出格式",
  "",
  "- 清单",
  "",
  "## 失败处理",
  "",
  "- 说明缺什么",
  "",
  "## 常见错误",
  "",
  "- 编造内容",
].join("\n");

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

async function post(base: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}/api/skills`, {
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

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  const skillsDir = resolve(dataDir, "skills");

  const empty = await post(base, { op: "list" });
  check("初始为空", empty["ok"] === true && itemsOf(empty).length === 0
    && empty["dir"] === skillsDir, JSON.stringify(empty));

  // ---- 新建（unique）----
  const saved = await post(base, { op: "save", id: "dup", text: SKILL_TEXT, unique: true });
  const firstId = String(saved["id"] ?? "");
  check("新建 Skill", saved["ok"] === true && firstId === "dup"
    && itemsOf(saved).length === 1
    && existsSync(resolve(skillsDir, firstId, "SKILL.md")), JSON.stringify(saved));
  const dup = await post(base, { op: "save", id: "dup", text: SKILL_TEXT, unique: true });
  check("unique 自动换 id", dup["ok"] === true && dup["id"] === "dup-2",
    JSON.stringify(dup));

  const list1 = await post(base, { op: "list" });
  const row = itemsOf(list1).find((x) => x["id"] === firstId) ?? {};
  check("列表字段", row["name"] === "我的技能" && row["enabled"] === true
    && JSON.stringify(row["keywords"]) === JSON.stringify(["会议", "纪要"])
    && row["uses"] === 0 && row["last_used"] === 0
    && String(row["path"]).endsWith("SKILL.md"), JSON.stringify(row));

  // ---- lint ----
  const lintOk = await post(base, { op: "lint", text: SKILL_TEXT, id: firstId });
  const okRows = itemsOf(lintOk);
  check("lint 通过", lintOk["ok"] === true && okRows.length === 1
    && okRows[0]?.["level"] === "ok" && okRows[0]?.["field"] === "all",
    JSON.stringify(lintOk));
  const lintBad = await post(base, { op: "lint", text: "没有 frontmatter", id: "bad id" });
  const badFields = itemsOf(lintBad).map((x) => x["field"]);
  check("lint 报错", badFields.includes("frontmatter") && badFields.includes("name")
    && badFields.includes("description"), JSON.stringify(lintBad));

  // ---- 参考文件 ----
  const sf = await post(base, { op: "save_file", id: firstId, file: "notes.md", text: "参考内容" });
  check("保存参考文件", sf["ok"] === true && ((sf["files"] as Dict[]) ?? []).some(
    (f) => f["name"] === "notes.md" && Number(f["size"] ?? 0) > 0,
  ), JSON.stringify(sf));
  const rf = await post(base, { op: "read_file", id: firstId, file: "notes.md" });
  check("读取参考文件", rf["ok"] === true && rf["text"] === "参考内容\n", JSON.stringify(rf));
  const sfBad = await post(base, { op: "save_file", id: firstId, file: "x.exe", text: "a" });
  check("参考文件名非法 400", sfBad["__status"] === 400, JSON.stringify(sfBad));

  // ---- trigger ----
  const tr = await post(base, { op: "trigger", text: "帮我整理会议纪要" });
  const matches = (tr["matches"] as Dict[]) ?? [];
  check("触发匹配", tr["ok"] === true
    && matches.some((m) => m["id"] === firstId && m["score"] === 6)
    && String(tr["hint"]).includes(`（id: ${firstId}）`), JSON.stringify(tr));

  // ---- 组合指令 /skill <id|名称> [补充说明] ----
  const trSkillId = await post(base, { op: "trigger", text: `/skill ${firstId} 帮我确认目标` });
  const trSkillM = (trSkillId["matches"] as Dict[]) ?? [];
  check("组合指令按 id 显式命中", trSkillId["ok"] === true
    && String(trSkillId["hint"]).includes(`skill_read(id="${firstId}")`)
    && String(trSkillId["hint"]).includes("帮我确认目标")
    && trSkillM.length === 1 && trSkillM[0]?.["id"] === firstId && trSkillM[0]?.["score"] === 100,
  JSON.stringify(trSkillId));
  const trSkillName = await post(base, { op: "trigger", text: "/skill 我的技能 补充说明" });
  check("组合指令按名称显式命中", trSkillName["ok"] === true
    && String(trSkillName["hint"]).includes(`skill_read(id="${firstId}")`)
    && String(trSkillName["hint"]).includes("补充说明"), JSON.stringify(trSkillName));
  const trSkillBad = await post(base, { op: "trigger", text: "/skill no-such-skill 内容" });
  check("组合指令未知 Skill 不伪造命中", trSkillBad["ok"] === true
    && !String(trSkillBad["hint"]).includes("用户明确要求使用 Skill")
    && ((trSkillBad["matches"] as unknown[]) ?? []).length === 0, JSON.stringify(trSkillBad));

  // ---- 导出 / 导入 zip ----
  const ex = await post(base, { op: "export", id: firstId });
  const b64 = String(ex["data"] ?? "");
  const zip = new Uint8Array(Buffer.from(b64, "base64"));
  const names = Object.keys(unzipSync(zip));
  check("导出 zip", ex["ok"] === true && ex["filename"] === "dup.zip"
    && names.includes("SKILL.md") && names.includes("references/notes.md"),
    JSON.stringify({ f: ex["filename"], names }));

  const im = await post(base, { op: "import", data: b64, filename: "imported.zip" });
  check("导入 zip", im["ok"] === true && im["id"] === "imported"
    && itemsOf(im).length === 3, JSON.stringify(im));

  const badZip = await post(base, { op: "import", data: "aGk=" });
  check("非法 zip 400", badZip["__status"] === 400
    && badZip["error"] === "不是有效的 zip 文件", JSON.stringify(badZip));

  // ---- 从文件夹导入 ----
  const folder = resolve(tmpRoot, "folder-skill");
  mkdirSync(resolve(folder, "references"), { recursive: true });
  writeFileSync(resolve(folder, "SKILL.md"), SKILL_TEXT, "utf8");
  writeFileSync(resolve(folder, "references", "a.md"), "A", "utf8");
  const imp = await post(base, { op: "import_path", path: folder });
  check("从文件夹导入", imp["ok"] === true
    && itemsOf(imp).some((x) => x["id"] === imp["id"]
      && ((x["files"] as Dict[]) ?? []).some((f) => f["name"] === "a.md")),
    JSON.stringify(imp));

  const noMain = await post(base, { op: "import_path", path: tmpRoot });
  check("缺 SKILL.md 400", noMain["__status"] === 400
    && String(noMain["error"]).startsWith("文件夹里没有 SKILL.md"), JSON.stringify(noMain));

  // ---- 启停 / 删除 ----
  const off = await post(base, { op: "toggle", id: firstId, enabled: false });
  const offRow = itemsOf(off).find((x) => x["id"] === firstId) ?? {};
  check("停用 Skill", off["ok"] === true && offRow["enabled"] === false,
    JSON.stringify(offRow));

  const delFile = await post(base, { op: "delete_file", id: firstId, file: "notes.md" });
  check("删除参考文件", delFile["ok"] === true
    && ((delFile["files"] as unknown[]) ?? []).length === 0, JSON.stringify(delFile));

  const del = await post(base, { op: "delete", id: "dup-2" });
  check("删除 Skill", del["ok"] === true
    && !itemsOf(del).some((x) => x["id"] === "dup-2"), JSON.stringify(del));
  const delAgain = await post(base, { op: "delete", id: "dup-2" });
  check("重复删除 400", delAgain["__status"] === 400
    && delAgain["error"] === "没有这个 Skill", JSON.stringify(delAgain));

  const badOp = await post(base, { op: "nope" });
  check("未知操作 400", badOp["__status"] === 400, JSON.stringify(badOp));

  // 参考文件确实落到 references/ 下
  check("参考文件落盘", existsSync(resolve(skillsDir, firstId, "references")),
    skillsDir);

  if (failures.length) {
    console.log("FAIL skills-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   skills-api");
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
