/**
 * 同步读取富文档正文的内部小工具：供 agent 的 read_file 通过子进程调用。
 * 输入：文件绝对路径 [+ 页码]；输出：{text,warn[,page,total,start_line,end_line]} JSON。
 */
import { extract, pdfPageSlice } from "../apps/server/src/domain/docparse.ts";

const path = String(process.argv[2] ?? "");
const page = Number.parseInt(String(process.argv[3] ?? ""), 10) || 0;
if (!path) {
  process.stdout.write(JSON.stringify({ text: null, warn: "缺少文件路径" }));
  process.exit(0);
}
try {
  const raw = new Uint8Array(await Bun.file(path).arrayBuffer());
  if (page > 0) {
    const slice = await pdfPageSlice(raw, page);
    if (!slice) {
      process.stdout.write(JSON.stringify({
        text: null,
        warn: `取不到第 ${page} 页的文本层（页码越界或该页是图片）。`,
      }));
    } else {
      process.stdout.write(JSON.stringify({
        text: slice.text,
        warn: "",
        page: slice.page,
        total: slice.total,
        start_line: slice.start_line,
        end_line: slice.end_line,
      }));
    }
  } else {
    const res = await extract(path, raw);
    process.stdout.write(JSON.stringify(res));
  }
} catch (e) {
  process.stdout.write(JSON.stringify({ text: null, warn: `解析失败：${(e as Error).message}` }));
}
