/**
 * 输入引用与附件：parseMentions / codeRef / folderRefs / projectRules /
 * saveUpload / 提问卡附件解析。文件名排在 core.test.ts 之后（GM_DATA_DIR 依赖）。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  codeRef, folderRefs, fromClient, parseMentions, projectRules,
} from "../../apps/server/src/domain/fileref.ts";
import { deleteSessionUploads, saveUpload } from "../../apps/server/src/domain/uploads.ts";
import { buildAskAttachments } from "../../apps/server/src/domain/askAttachments.ts";

const box = mkdtempSync(join(tmpdir(), "gm-input-refs-"));

afterAll(() => {
  try {
    rmSync(box, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* 忽略 Windows 句柄残留 */
  }
});

describe("input refs", () => {
  test("parseMentions：路径 + 页码，末尾标点不算路径", () => {
    expect(parseMentions("看 @out/a.pdf#3 和 @b.txt，还有 @某人")).toEqual([
      ["out/a.pdf", 3],
      ["b.txt", 0],
      ["某人", 0],
    ]);
  });

  test("codeRef：行区间 1 起、含两端", () => {
    const p = join(box, "a.py");
    writeFileSync(p, "l1\nl2\nl3\nl4\n");
    const r = codeRef(box, p, 2, 3);
    expect(r?.text).toBe("l2\nl3");
    expect(r?.start).toBe(2);
    expect(r?.end).toBe(3);
  });

  test("folderRefs 跳过 node_modules，projectRules 读 AGENTS.md", () => {
    const proj = join(box, "proj");
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "node_modules"), { recursive: true });
    writeFileSync(join(proj, "src", "m.ts"), "export const a = 1;\n");
    writeFileSync(join(proj, "node_modules", "x.js"), "ignored\n");
    writeFileSync(join(proj, "AGENTS.md"), "规则一\n");
    const refs = folderRefs(proj, "src");
    expect(refs.map((x) => x.path)).toEqual(["src/m.ts"]);
    expect(projectRules(proj)).toContain("## 项目规则（AGENTS.md，必须遵守）");
    expect(projectRules(proj)).not.toContain("CLAUDE.md");
  });

  test("fromClient：workspace 只置标记，不产 ref", async () => {
    const [refs, force] = await fromClient(
      [{ type: "workspace" }, { type: "problems" }], box, [], [],
    );
    expect(force).toBe(true);
    expect(refs.length).toBe(1);
    expect(refs[0].path).toBe("IDE 问题");
  });

  test("fromClient：note 引用只接受笔记库内的存在文件", async () => {
    const [refs] = await fromClient([
      { type: "note", path: "../越界.md" },
      { type: "note", path: "不存在.md" },
      { type: "note", path: "" },
    ], box, [], []);
    expect(refs).toEqual([]);
  });

  test("saveUpload / 提问卡附件：落盘 + 文本解析", async () => {
    const b64 = Buffer.from("你好，附件\n", "utf8").toString("base64");
    const up = saveUpload("s_ref", "text/plain", b64, "note.txt");
    expect(up?.id.startsWith("att_")).toBe(true);
    expect(up?.size).toBe(Buffer.byteLength("你好，附件\n"));

    const atts = await buildAskAttachments("s_ref", {
      docs: [{ name: "note.txt", mime: "text/plain", data: b64 }],
    });
    expect(atts).not.toBeNull();
    const docs = (atts?.docs ?? []) as Array<Record<string, unknown>>;
    expect(docs.length).toBe(1);
    expect(docs[0]["text"]).toContain("你好，附件");
    expect(docs[0]["chars"]).toBeGreaterThan(0);
    deleteSessionUploads("s_ref");
  });
});
