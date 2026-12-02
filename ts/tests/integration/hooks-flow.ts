/**
 * 生命周期钩子（command 型）集成测试：block / context / fail-open / 总开关。
 * 用法（仓库根目录）：bun run ts/tests/integration/hooks-flow.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TMP = mkdtempSync(join(tmpdir(), "gm-hooks-"));

const SCRIPTS: Record<string, string> = {
  "ctx.js": 'process.stdout.write(JSON.stringify({context:"CTX"}));',
  "block.js": 'process.stdout.write(JSON.stringify({decision:"block",reason:"不许写"}));',
  "fail.js": "process.stdout.write('not-json'); process.exit(3);",
  "garbage.js": 'console.log("Active code page: 65001"); console.log(JSON.stringify({context:"AFTER"}));',
};

for (const [name, body] of Object.entries(SCRIPTS)) {
  writeFileSync(join(TMP, name), body, "utf8");
}

const q = (s: string): string => `"${s.replace(/"/g, '\\"')}"`;
const node = (name: string): string => `node ${q(join(TMP, name))}`;

const CASES: Array<{ name: string; case: Dict }> = [
  {
    name: "off",
    case: {
      dir: TMP,
      config: { hooks_enabled: false, hooks: { UserPromptSubmit: [{ type: "command", command: node("ctx.js") }] } },
    },
  },
  {
    name: "ctx",
    case: {
      dir: TMP,
      config: {
        hooks_enabled: true,
        hooks: {
          UserPromptSubmit: [{ type: "command", command: node("ctx.js") }],
          SessionStart: [{ type: "command", command: node("ctx.js") }],
          Stop: [{ type: "command", command: node("garbage.js") }],
        },
      },
    },
  },
  {
    name: "block",
    case: {
      dir: TMP,
      config: {
        hooks_enabled: true,
        hooks: {
          PreToolUse: [{ type: "command", command: node("block.js") }],
        },
      },
    },
  },
  {
    name: "fail-closed",
    case: {
      dir: TMP,
      config: {
        hooks_enabled: true,
        hooks: {
          PreToolUse: [{ type: "command", command: node("fail.js"), fail_open: false }],
        },
      },
    },
  },
  {
    name: "fail-open",
    case: {
      dir: TMP,
      config: {
        hooks_enabled: true,
        hooks: {
          PostToolUse: [{ type: "command", command: node("fail.js") }],
        },
      },
    },
  },
];

let failed = 0;
for (const item of CASES) {
  const dir = join(TMP, item.name);
  mkdirSync(dir, { recursive: true });
  const proc = Bun.spawn({
    cmd: ["bun", "run", "ts/tools/dump_hooks_case.ts"],
    cwd: ROOT,
    env: { ...process.env, GM_DATA_DIR: dir, HOOKS_CASE: JSON.stringify({ ...item.case, dir }) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  const code = await proc.exited;
  const idx = text.lastIndexOf("###RESULT###");
  if (idx < 0 || code !== 0) {
    failed += 1;
    console.log(`FAIL ${item.name}：exit ${code}\n${text.slice(-800)}\n${err.slice(-800)}`);
    continue;
  }
  const out = JSON.parse(text.slice(idx + "###RESULT###".length).trim()) as Dict;
  const before = out["before"] as Dict;
  const ok = (() => {
    switch (item.name) {
      case "off":
        return out["enabled"] === false && out["prompt"] === "" && before["decision"] === "";
      case "ctx":
        return out["prompt"] === "CTX" && out["session"] === "CTX"
          && ((out["stop"] as Dict)["contexts"] as string[])[0] === "AFTER";
      case "block":
        return before["decision"] === "block" && before["reason"] === "不许写";
      case "fail-closed":
        return before["decision"] === "block" && String(before["reason"]).includes("fail-closed");
      case "fail-open":
        return (out["after"] as Dict)["decision"] === "";
      default:
        return false;
    }
  })();
  if (!ok) {
    failed += 1;
    console.log(`FAIL ${item.name}: ${JSON.stringify(out)}`);
  }
}
console.log(`\n${CASES.length - failed}/${CASES.length} 通过`);
try {
  rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
} catch {
  /* ignore */
}
process.exit(failed ? 1 : 0);
