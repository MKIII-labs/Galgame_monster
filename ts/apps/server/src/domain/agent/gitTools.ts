/**
 * Git 只读工具：对齐 app/agent/tools_git.py 的 _t_git_status / _t_git_diff / _t_git_log。
 */
import {
  diffFileAsync, GitError, logAsync, statusAsync,
} from "../git.ts";

type Dict = Record<string, unknown>;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

async function gitStatusText(root: string): Promise<string> {
  const st = await statusAsync(root);
  if (!st["ok"]) return "❌ " + str(st["reason"]);
  const lines: string[] = ["分支：" + str(st["branch"])];
  const ahead = Number(st["ahead"] ?? 0) || 0;
  const behind = Number(st["behind"] ?? 0) || 0;
  if (ahead || behind) lines.push(`与上游：领先 ${ahead}、落后 ${behind}`);
  const files = Array.isArray(st["files"]) ? (st["files"] as Dict[]) : [];
  if (!files.length) {
    lines.push("工作区干净，没有改动。");
  } else {
    lines.push(`改动 ${files.length} 个文件：`);
    for (const f of files.slice(0, 80)) {
      const tag = f["untracked"] ? "未跟踪"
        : (f["staged"] && !f["unstaged"] ? "已暂存" : "未暂存");
      lines.push(`  [${tag}] ${str(f["path"])}`);
    }
  }
  return lines.join("\n");
}

async function gitDiffText(root: string, args: Dict): Promise<string> {
  const rel = str(args["path"]).trim();
  if (!rel) return "请提供 path：要看哪个文件（沙箱内相对路径）";
  const d = await diffFileAsync(root, rel, Boolean(args["staged"]));
  if (d["binary"]) return `${rel}：二进制文件，不做文本 diff`;
  const hunks = Array.isArray(d["hunks"]) ? (d["hunks"] as Dict[]) : [];
  if (!hunks.length) return `${rel}：没有可见改动（可能没改，或只在空白上不同）`;
  const out: string[] = [`${rel}  +${Number(d["adds"] ?? 0)} -${Number(d["dels"] ?? 0)}`];
  let shown = 0;
  for (const h of hunks) {
    if (shown >= 400) {
      out.push("…（diff 过长，已截断）");
      break;
    }
    out.push(`@@ -${Number(h["old_start"] ?? 1)} +${Number(h["new_start"] ?? 1)} @@`
      + `（前 ${Number(h["gap_before"] ?? 0)} 行已折叠）`);
    const oldLines = Array.isArray(h["old"]) ? (h["old"] as string[]) : [];
    const oldKinds = Array.isArray(h["old_kinds"]) ? (h["old_kinds"] as string[]) : [];
    oldLines.forEach((line, i) => {
      out.push((oldKinds[i] === "del" ? "-" : " ") + line);
      shown += 1;
    });
    const newLines = Array.isArray(h["new"]) ? (h["new"] as string[]) : [];
    const newKinds = Array.isArray(h["new_kinds"]) ? (h["new_kinds"] as string[]) : [];
    newLines.forEach((line, i) => {
      out.push((newKinds[i] === "ins" ? "+" : " ") + line);
      shown += 1;
    });
  }
  return out.join("\n");
}

async function gitLogText(root: string, args: Dict): Promise<string> {
  const r = await logAsync(root, args["limit"]);
  if (!r["ok"]) return "❌ " + str(r["error"]);
  const items = Array.isArray(r["items"]) ? (r["items"] as Dict[]) : [];
  if (!items.length) return "还没有任何提交。";
  return items.map(
    (x) => `${str(x["hash"])}  ${str(x["date"])}  ${str(x["author"])}  ${str(x["subject"])}`,
  ).join("\n");
}

/** 执行一个只读 git 工具；GitError 转成 ❌ 文本，其余异常交给调用方。 */
export async function runGitTool(
  root: string, name: string, argsIn: unknown,
): Promise<string> {
  const args = argsIn && typeof argsIn === "object" && !Array.isArray(argsIn)
    ? (argsIn as Dict) : {};
  try {
    if (name === "git_status") return await gitStatusText(root);
    if (name === "git_diff") return await gitDiffText(root, args);
    if (name === "git_log") return await gitLogText(root, args);
    return `❌ 未知工具：${name}`;
  } catch (e) {
    if (e instanceof GitError) return "❌ " + e.message;
    throw e;
  }
}
