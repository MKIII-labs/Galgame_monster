/** attachment_read：列出 / 文档分段 / 图片缺文件 / 页码缺数据。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-att-"));
process.env.GM_DATA_DIR = dataDir;

const fail: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) fail.push(`${name}${detail ? "：" + detail : ""}`);
}

async function main(): Promise<void> {
  try {
    const { saveSession } = await import("../../apps/server/src/domain/sessions.ts");
    const { attachmentRead } = await import(
      "../../apps/server/src/domain/agent/attachmentRead.ts"
    );
    const sid = "s_att_test";
    const longText = "0123456789".repeat(200);
    saveSession({
      id: sid, title: "t", updated_at: Date.now() / 1000,
      messages: [{
        role: "user", content: "看附件",
        docs: [{
          id: "att_doc", name: "note.md", file: "note.md", mime: "text/markdown",
          text: longText, pages: ["第一页正文", "第二页正文"],
        }],
        images: [{ id: "att_missing", name: "picture.png", mime: "image/png", size: 10 }],
      }],
    } as never);

    const list = await attachmentRead(sid, {});
    check("列表含文档", list.includes("att_doc"), list.slice(0, 120));
    check("列表含图片", list.includes("att_missing") && list.includes("图片"), list.slice(0, 120));

    const doc = await attachmentRead(sid, { id: "att_doc", offset: 10, limit: 500 });
    check("文档头", doc.includes("全文 2000 字"), doc.slice(0, 80));
    check("文档分段", doc.includes(longText.slice(10, 510)));
    check("还有剩余提示", doc.includes("offset=510"), doc.slice(-80));

    const pages = await attachmentRead(sid, { id: "att_doc", pages: "2" });
    check("按页读取", pages.includes("第二页正文") && !pages.includes("第一页正文"));

    const missing = await attachmentRead(sid, { id: "att_missing" });
    check("图片文件缺失", missing.startsWith("❌") && missing.includes("不存在"), missing);

    const unknown = await attachmentRead(sid, { id: "att_nope" });
    check("未知附件", unknown.startsWith("❌"), unknown);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
  if (fail.length) {
    for (const f of fail) console.error("FAIL " + f);
    console.log(`${0} pass / ${fail.length} fail`);
    process.exit(1);
  }
  console.log("6 pass / 0 fail");
}

await main();
