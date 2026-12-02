/**
 * 目录选择框：stdout 解析与「同时只开一个」互斥（对齐 app/agent/plan.py）。
 * 用 GM_PICK_DIR_FAKE 避免真的弹窗。
 */
import { afterAll, expect, test } from "bun:test";
import { parsePickOutput, pickDirectory } from "../../apps/server/src/domain/pickDir.ts";

const cwd = process.cwd();

afterAll(() => {
  delete process.env.GM_PICK_DIR_FAKE;
});

test("parsePickOutput：只认最后一条标记，忽略噪声与引号", () => {
  expect(parsePickOutput(`some log\n__GM_PICK__${cwd}\nmore`)).toBe(cwd);
  expect(parsePickOutput(`__GM_PICK__ "${cwd}"`)).toBe(cwd);
  expect(parsePickOutput("__GM_PICK__")).toBe("");
  expect(parsePickOutput("no mark here")).toBe("");
  expect(parsePickOutput(`__GM_PICK__${cwd}\\not-exist-xyz`)).toBe("");
});

test("pickDirectory：并发只开一个窗口", async () => {
  process.env.GM_PICK_DIR_FAKE = cwd;
  const [a, b] = await Promise.all([pickDirectory(""), pickDirectory("")]);
  const rows = [a, b];
  const busy = rows.filter((r) => r[1] === true);
  const ok = rows.filter((r) => r[1] === false && r[0] === cwd);
  expect(busy.length).toBe(1);
  expect(ok.length).toBe(1);

  const again = await pickDirectory("");
  expect(again).toEqual([cwd, false]);

  process.env.GM_PICK_DIR_FAKE = "";
  expect(await pickDirectory("")).toEqual(["", false]);
});
