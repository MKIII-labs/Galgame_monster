/**
 * 同步读取富文档正文的内部小工具：供 agent 的 read_file 通过子进程调用。
 * 输入：文件绝对路径；输出：{text,warn} JSON。
 */
import { extract } from "../apps/server/src/domain/docparse.ts";

const path = String(process.argv[2] ?? "");
if (!path) {
  process.stdout.write(JSON.stringify({ text: null, warn: "缺少文件路径" }));
  process.exit(0);
}
try {
  const raw = new Uint8Array(await Bun.file(path).arrayBuffer());
  const res = await extract(path, raw);
  process.stdout.write(JSON.stringify(res));
} catch (e) {
  process.stdout.write(JSON.stringify({ text: null, warn: `解析失败：${(e as Error).message}` }));
}
