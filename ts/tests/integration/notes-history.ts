/**
 * 笔记版本与保存冲突（独立进程，避免影响单元测试的数据目录）：
 * - 覆盖前自动生成版本快照；
 * - 版本列表 / 读取 / 手动快照；
 * - base_rev 不一致时返回冲突且不写盘；
 * - force 覆盖；内容未变不重复写 / 不产生版本；
 * - .versions 等隐藏路径不能从笔记接口访问。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/notes-history.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-notes-history-"));
process.env.GM_DATA_DIR = dataDir;

const notes = await import("../../apps/server/src/domain/notes.ts");

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function main(): Promise<void> {
  const [created] = notes.createNote("v/a.md", "one\n");
  check("新建笔记", created === true, String(created));

  const revOne = notes.contentRev("one\n");
  const saved = notes.saveNote("v/a.md", "two\n", { baseRev: revOne });
  check("正常保存成功并返回新版本号", saved.ok && !!saved.rev && saved.rev !== revOne,
    JSON.stringify(saved));
  check("覆盖前自动生成版本", saved.versioned === true, JSON.stringify(saved));

  const versions = notes.listVersions("v/a.md");
  check("版本列表有 1 条", versions.length === 1, JSON.stringify(versions));
  check("版本内容是被覆盖前的原文",
    notes.readVersion("v/a.md", versions[0].id) === "one\n",
    String(notes.readVersion("v/a.md", versions[0].id)));

  const conflict = notes.saveNote("v/a.md", "three\n", { baseRev: revOne });
  check("旧版本号保存返回冲突", conflict.ok === false && conflict.conflict === true,
    JSON.stringify(conflict));
  check("冲突返回服务器当前内容", conflict.content === "two\n", String(conflict.content));
  check("冲突时没有写盘", notes.readNote("v/a.md") === "two\n", String(notes.readNote("v/a.md")));

  const forced = notes.saveNote("v/a.md", "three\n", { baseRev: "wrong", force: true });
  check("force 覆盖成功", forced.ok === true && forced.rev !== saved.rev,
    JSON.stringify(forced));

  const manual = notes.createVersion("v/a.md");
  check("手动保存版本", !!manual, manual);
  const versions2 = notes.listVersions("v/a.md");
  check("手动版本进入列表", versions2.length >= 2, JSON.stringify(versions2));
  check("手动版本内容是当前正文", notes.readVersion("v/a.md", manual) === "three\n",
    String(notes.readVersion("v/a.md", manual)));

  const same = notes.saveNote("v/a.md", "three\n", { baseRev: forced.rev });
  check("内容未变不重复写", same.ok === true && same.versioned === false, JSON.stringify(same));

  check("隐藏目录不可通过笔记接口写入",
    notes.saveNote(".versions/x.md", "x", {}).ok === false);
  check("路径穿越不可读取版本", notes.listVersions("../x").length === 0);

  check("内部 writeNote 仍可用", notes.writeNote("v/b.md", "b\n") === true);
}

try {
  await main();
} finally {
  try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  catch { /* ignore */ }
}

if (failures.length) {
  for (const failure of failures) console.error("FAIL " + failure);
  console.log(`0 pass / ${failures.length} fail`);
  process.exit(1);
}
console.log("16 pass / 0 fail");
