/** IDE 文件接口 parity 的 TS 侧执行器（与 dump_fs_case.py 对偶）。 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  deleteEntry, ensureEntry, imageMime, readBytes, readText, renameEntry, tree, writeText,
} from "../apps/server/src/domain/agent/fsApi.ts";

type Dict = Record<string, unknown>;

const c = JSON.parse(process.env.FS_CASE ?? "{}") as Dict;
const root = String(c["sandbox"] ?? "");

for (const [rel, b64] of Object.entries((c["files"] as Dict) ?? {})) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, Buffer.from(String(b64), "base64"));
}

function norm(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === "object") {
    const out: Dict = {};
    for (const [k, val] of Object.entries(v as Dict)) {
      if (k === "mtime") out[k] = 0;
      else if (k === "root") out[k] = "<root>";
      else out[k] = norm(val);
    }
    return out;
  }
  return v;
}

const out: unknown[] = [];
for (const step of (Array.isArray(c["steps"]) ? (c["steps"] as Dict[]) : [])) {
  const op = step["op"];
  try {
    if (op === "tree") {
      out.push(tree(root));
    } else if (op === "read") {
      out.push(readText(root, step["path"]));
    } else if (op === "read_bytes") {
      const [data, size] = readBytes(root, step["path"]);
      out.push([data.length, size]);
    } else if (op === "mime") {
      out.push(imageMime(step["path"] || ""));
    } else if (op === "write") {
      out.push(writeText(root, step["path"], step["content"], step["base_mtime"]));
    } else if (op === "new") {
      out.push(ensureEntry(root, step["path"], Boolean(step["dir"])));
    } else if (op === "rename") {
      out.push(renameEntry(root, step["path"], step["name"]));
    } else if (op === "delete") {
      out.push(deleteEntry(root, step["path"], Boolean(step["recursive"])));
    } else {
      out.push({ error: `unknown op ${String(op)}` });
    }
  } catch (e) {
    out.push({ error: (e as Error).message });
  }
}
void existsSync;
process.stdout.write("###RESULT###" + JSON.stringify(norm(out)));
