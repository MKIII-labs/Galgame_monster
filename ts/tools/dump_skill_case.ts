/** Skill parity 的 TS 侧执行器（与 dump_skill_case.py 对偶）。 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONFIG_FILE } from "../packages/shared/src/index.ts";

type Dict = Record<string, unknown>;

const c = JSON.parse(process.env.SKILL_CASE ?? "{}") as Dict;
const sk = await import("../apps/server/src/domain/skills.ts");
const { DATA_DIR } = await import("../packages/shared/src/index.ts");

if (c["config"] !== undefined && c["config"] !== null) {
  mkdirSync(resolve(CONFIG_FILE, ".."), { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(c["config"], null, 2), "utf8");
}
for (const [sid, text] of Object.entries((c["skills"] as Dict) ?? {})) {
  const folder = join(DATA_DIR, "skills", sid);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, sk.FILE_NAME), String(text), "utf8");
}
for (const [sid, refs] of Object.entries((c["refs"] as Dict) ?? {})) {
  const refDir = join(DATA_DIR, "skills", sid, sk.REF_DIR);
  mkdirSync(refDir, { recursive: true });
  for (const [name, text] of Object.entries((refs as Dict) ?? {})) {
    writeFileSync(join(refDir, name), String(text), "utf8");
  }
}

if (c["seed"]) sk.seedDefaults();

const out: unknown[] = [];
for (const step of (Array.isArray(c["steps"]) ? (c["steps"] as Dict[]) : [])) {
  const op = step["op"];
  try {
    if (op === "index") {
      out.push(sk.indexBlock());
    } else if (op === "trigger") {
      out.push(sk.triggerHint(step["text"] || "", Number(step["limit"] || 2)));
    } else if (op === "body") {
      out.push(sk.body(step["id"] || ""));
    } else if (op === "ref") {
      out.push(sk.readReference(step["id"] || "", step["file"] || ""));
    } else if (op === "read") {
      out.push(sk.runSkillRead((step["args"] as Dict) ?? {}));
    } else if (op === "save") {
      out.push(sk.saveSkill(step["id"] || "", step["text"] || ""));
    } else if (op === "delete") {
      out.push(sk.deleteSkill(step["id"] || ""));
    } else if (op === "enable") {
      out.push(sk.setSkillEnabled(step["id"] || "", step["on"] ?? true));
    } else if (op === "template") {
      out.push(sk.template(String(step["name"] || "新 Skill")));
    } else {
      out.push({ error: `unknown op ${String(op)}` });
    }
  } catch (e) {
    out.push({ error: (e as Error).message });
  }
}
process.stdout.write("###RESULT###" + JSON.stringify(out));
