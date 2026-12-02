/**
 * pyright 客户端的协议层验证（不依赖真实 pyright）：
 * 用 ts/tools/fake-lsp.ts 当服务端，校验 JSON-RPC 收发、文档同步、诊断等待、
 * 符号扁平化、跳转转换、悬停与重命名方案。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/lsp-stub.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";
import {
  changedLines, diagnosticsItems, gotoItems, hoverText, lspAvailable,
  renamePlan, setLauncherForTest, shutdown, symbolItems,
} from "../../apps/server/src/domain/lsp.ts";

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

const tmp = mkdtempSync(join(tmpdir(), "gm-lsp-stub-"));
mkdirSync(tmp, { recursive: true });
const aFile = resolve(tmp, "a.py");
const bFile = resolve(tmp, "b.py");
writeFileSync(aFile, "foo = 1\nprint(foo)\n", "utf8");
writeFileSync(bFile, "from a import foo\n", "utf8");

setLauncherForTest([process.execPath, resolve(ROOT, "ts/tools/fake-lsp.ts")]);

async function main(): Promise<void> {
  check("启动方式可用", lspAvailable() === true);

  const [diags, dErr] = await diagnosticsItems(tmp, aFile, 5);
  check("诊断（过滤噪音 / info）", dErr === "" && diags.length === 2
    && diags[0]?.["severity"] === 8 && diags[0]?.["line"] === 1 && diags[0]?.["col"] === 0
    && diags[0]?.["endCol"] === 2 && diags[0]?.["code"] === "E001"
    && diags[0]?.["message"] === "bad thing second line"
    && diags[1]?.["severity"] === 4 && diags[1]?.["line"] === 2
    && diags[1]?.["col"] === 1 && diags[1]?.["code"] === "W002",
    JSON.stringify({ diags, dErr }));

  const [missingDiags, missingErr] = await diagnosticsItems(tmp, resolve(tmp, "nope.py"));
  check("诊断文件不存在", missingDiags.length === 0
    && missingErr === "文件不存在：nope.py", missingErr);

  const [symbols, sErr] = await symbolItems(tmp, aFile);
  check("符号树扁平化", sErr === "" && symbols.length === 2
    && symbols[0]?.["name"] === "Foo" && symbols[0]?.["detail"] === "class"
    && symbols[0]?.["line"] === 1 && symbols[0]?.["depth"] === 0
    && symbols[1]?.["name"] === "bar" && symbols[1]?.["line"] === 2
    && symbols[1]?.["depth"] === 1, JSON.stringify(symbols));

  const [defs, gErr] = await gotoItems(tmp, "definition", aFile, 1, 0, "foo");
  check("跳转定义（1 基）", gErr === "" && defs.length === 1
    && defs[0]?.["path"] === "a.py" && defs[0]?.["line"] === 5
    && defs[0]?.["col"] === 4, JSON.stringify(defs));

  const [refs, rErr] = await gotoItems(tmp, "references", aFile, 1, 0, "foo");
  check("查找引用", rErr === "" && refs.length === 2
    && refs[0]?.["line"] === 2 && refs[1]?.["line"] === 3, JSON.stringify(refs));

  const [impl, iErr] = await gotoItems(tmp, "implementation", aFile, 1, 0, "foo");
  check("没有实现时返回空", iErr === "" && impl.length === 0, JSON.stringify(impl));

  const [badKind, badKindErr] = await gotoItems(tmp, "nope", aFile, 1);
  check("未知 kind", badKind.length === 0 && badKindErr === "未知的 kind：nope", badKindErr);

  const [hover, hErr] = await hoverText(tmp, aFile, 1, 0, "foo");
  check("悬停文本", hErr === "" && hover === "def foo() -> int", hover);

  const [files, note] = await renamePlan(tmp, aFile, 1, "foo", "baz");
  const first = (files ?? [])[0] ?? {};
  check("重命名方案", files !== null && files.length === 1
    && first["rel"] === "a.py" && first["old"] === "foo = 1\nprint(foo)\n"
    && first["new"] === "baz = 1\nprint(foo)\n"
    && String(note).startsWith("重命名「foo」→「baz」：1 个文件、1 处改动"),
    JSON.stringify({ first, note }));
  check("改动行数", changedLines(first) === 1, String(changedLines(first)));

  const [noName, noNameNote] = await renamePlan(tmp, aFile, 1, "foo", "  ");
  check("缺少 new_name", noName === null && noNameNote === "❌ 缺少 new_name", noNameNote);

  const [noFile, noFileNote] = await renamePlan(tmp, resolve(tmp, "nope.py"), 1, "foo", "baz");
  check("重命名文件不存在", noFile === null
    && noFileNote === "❌ 文件不存在：nope.py", noFileNote);

  // 第二次同步：文件内容变化 → didChange 新版本，诊断仍然可等
  writeFileSync(aFile, "foo = 2\n", "utf8");
  const [diags2, d2Err] = await diagnosticsItems(tmp, aFile, 5);
  check("文件变化后仍能取诊断", d2Err === "" && diags2.length === 2, JSON.stringify({ diags2, d2Err }));

  shutdown();

  if (failures.length) {
    console.log("FAIL lsp-stub");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   lsp-stub");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  shutdown();
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  process.exit(2);
});
