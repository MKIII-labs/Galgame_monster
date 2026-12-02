/** 撤销栈 parity 的 TS 侧执行器。 */
import { readFileSync, writeFileSync } from "node:fs";
import {
  acceptToken, acceptTokens, ensureUndoLoaded, listSteps, previewUndo, redoToken,
  registerUndo, turnBegin, turnUndo, undoOldContent, undoToken,
} from "../apps/server/src/domain/agent/undoStore.ts";
import { snap } from "../apps/server/src/domain/agent/writeTools.ts";

type Dict = Record<string, unknown>;

const c = JSON.parse(process.env.UNDO_CASE ?? "{}") as Dict;
const sid = String(c["sid"] ?? "s_undo");
const root = String(c["root"] ?? "");
ensureUndoLoaded(sid);
const out: unknown[] = [];
const tokens: string[] = [];
const tokOf = (v: unknown): string => {
  const s = String(v ?? "");
  const m = /^@t(\d+)$/.exec(s);
  if (m) {
    const i = Number(m[1]) - 1;
    return i >= 0 && i < tokens.length ? tokens[i] : "";
  }
  return s;
};
for (const step of (Array.isArray(c["steps"]) ? (c["steps"] as Dict[]) : [])) {
  const op = step["op"];
  const path = String(step["path"] ?? "");
  if (op === "register") {
    if (step["write"]) writeFileSync(path, String(step["write"]), "utf8");
    const ops = [snap(path)];
    if (step["write2"] !== null && step["write2"] !== undefined) {
      writeFileSync(path, String(step["write2"]), "utf8");
    }
    const tk = registerUndo(sid, ops, String(step["label"] ?? ""));
    if (tk) tokens.push(tk);
    out.push(tk);
  } else if (op === "old") {
    out.push(undoOldContent(tokOf(step["token"]), path));
  } else if (op === "steps") {
    out.push(listSteps(sid));
  } else if (op === "undo") {
    out.push(undoToken(tokOf(step["token"])));
  } else if (op === "redo") {
    out.push(redoToken(tokOf(step["token"])));
  } else if (op === "accept") {
    out.push(acceptToken(tokOf(step["token"])));
  } else if (op === "accept_many") {
    const list = Array.isArray(step["tokens"]) ? (step["tokens"] as unknown[]) : [];
    out.push(acceptTokens(list.map((x) => tokOf(x))));
  } else if (op === "preview") {
    const list = Array.isArray(step["tokens"]) ? (step["tokens"] as unknown[]) : null;
    out.push(previewUndo(
      sid,
      list ? list.map((x) => tokOf(x)) : null,
      String(step["scope"] ?? ""),
      String(step["root"] ?? root),
    ));
  } else if (op === "turn_begin") {
    turnBegin(sid);
    out.push(null);
  } else if (op === "turn_undo") {
    out.push(turnUndo(sid));
  } else if (op === "read") {
    try {
      out.push(readFileSync(path, "utf8"));
    } catch {
      out.push(null);
    }
  } else {
    out.push({ error: `unknown op ${String(op)}` });
  }
}
process.stdout.write("###RESULT###" + JSON.stringify(out));
