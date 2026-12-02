/**
 * 读取权限规则文件：对齐 app/agent/rules.py（.gm/agent-rules.json + data/agent-rules.json）。
 * 只实现「读取 / 合并 / 匹配」，写入与命令的判定留给后续切片。
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { cleanSandbox } from "../agent.ts";

export interface RuleSet {
  allow: string[];
  ask: string[];
  deny: string[];
  commands: { allow: string[]; ask: string[]; deny: string[] };
  tools: { allow: string[]; ask: string[]; deny: string[] };
}

type Dict = Record<string, unknown>;

const RULES_REL = ".gm/agent-rules.json";

export function rulesPath(sandbox: unknown): string {
  const root = cleanSandbox(sandbox);
  return root ? join(root, ...RULES_REL.split("/")) : "";
}

/** 全局规则文件：写在 data/ 下，对所有项目生效。 */
export function globalRulesPath(): string {
  return join(DATA_DIR, "agent-rules.json");
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function strList(v: unknown): string[] {
  const arr = typeof v === "string" ? [v] : Array.isArray(v) ? v : [];
  return arr.map((x) => String(x).trim()).filter(Boolean);
}

function readRulesFile(path: string): [RuleSet, string] {
  const empty = (): RuleSet => ({
    allow: [], ask: [], deny: [],
    commands: { allow: [], ask: [], deny: [] },
    tools: { allow: [], ask: [], deny: [] },
  });
  if (!path || !isFile(path)) return [empty(), ""];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return [empty(), `规则文件无法解析：${(err as Error).message}`];
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return [empty(), "规则文件必须是 JSON 对象（allow / ask / deny 三个数组）"];
  }
  const row = raw as Dict;
  const out = empty();
  for (const key of ["allow", "ask", "deny"] as const) {
    out[key] = strList(row[key]).map((v) => v.replace(/\\/g, "/"));
  }
  const cmds = row["commands"];
  if (cmds && typeof cmds === "object" && !Array.isArray(cmds)) {
    for (const key of ["allow", "ask", "deny"] as const) {
      out.commands[key] = strList((cmds as Dict)[key]);
    }
  }
  const toolsRaw = row["tools"] && typeof row["tools"] === "object" && !Array.isArray(row["tools"])
    ? row["tools"] : row["permissions"];
  if (toolsRaw && typeof toolsRaw === "object" && !Array.isArray(toolsRaw)) {
    for (const key of ["allow", "ask", "deny"] as const) {
      out.tools[key] = strList((toolsRaw as Dict)[key]);
    }
  }
  return [out, ""];
}

/** 读项目级规则文件（.gm/agent-rules.json）。 */
export function loadRules(sandbox: unknown): [RuleSet, string] {
  return readRulesFile(rulesPath(sandbox));
}

/** 读全局规则文件（data/agent-rules.json）。 */
export function loadGlobalRules(): [RuleSet, string] {
  return readRulesFile(globalRulesPath());
}

/** 沙箱项目级规则 + data/ 全局规则合并（deny > ask > allow 由匹配方决定）。 */
export function loadEffectiveRules(sandbox: unknown): [RuleSet, string] {
  const [proj, perr] = loadRules(sandbox);
  const [glob, gerr] = loadGlobalRules();
  if (perr || gerr) {
    return [{
      allow: [], ask: [], deny: [],
      commands: { allow: [], ask: [], deny: [] },
      tools: { allow: [], ask: [], deny: [] },
    }, perr || gerr];
  }
  const out: RuleSet = {
    allow: [...glob.allow, ...proj.allow],
    ask: [...glob.ask, ...proj.ask],
    deny: [...glob.deny, ...proj.deny],
    commands: {
      allow: [...glob.commands.allow, ...proj.commands.allow],
      ask: [...glob.commands.ask, ...proj.commands.ask],
      deny: [...glob.commands.deny, ...proj.commands.deny],
    },
    tools: {
      allow: [...glob.tools.allow, ...proj.tools.allow],
      ask: [...glob.tools.ask, ...proj.tools.ask],
      deny: [...glob.tools.deny, ...proj.tools.deny],
    },
  };
  return [out, ""];
}

/** Python fnmatch.fnmatch 的等价实现（Windows 下两边都按小写比较）。 */
export function fnmatch(name: string, pattern: string): boolean {
  let n = name;
  let p = pattern;
  if (process.platform === "win32") {
    n = n.toLowerCase();
    p = p.toLowerCase();
  }
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "*") re += "[\\s\\S]*";
    else if (ch === "?") re += "[\\s\\S]";
    else if (ch === "[") {
      let j = i + 1;
      if (p[j] === "!") j++;
      if (p[j] === "]") j++;
      while (j < p.length && p[j] !== "]") j++;
      if (j >= p.length) {
        re += "\\[";
      } else {
        let stuff = p.slice(i + 1, j);
        if (stuff.startsWith("!")) stuff = "^" + stuff.slice(1);
        re += "[" + stuff.replace(/\\/g, "\\\\") + "]";
        i = j;
      }
    } else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  try {
    return new RegExp("^" + re + "$", "s").test(n);
  } catch {
    return false;
  }
}

export function matchRules(rules: RuleSet, rels: string[]): [string, string] {
  for (const kind of ["deny", "ask", "allow"] as const) {
    for (const pat of rules[kind]) {
      for (const rel of rels) {
        const base = rel.replace(/\\/g, "/").split("/").pop() ?? rel;
        if (fnmatch(rel, pat) || fnmatch(base, pat)) return [kind, pat];
      }
    }
  }
  return ["", ""];
}
