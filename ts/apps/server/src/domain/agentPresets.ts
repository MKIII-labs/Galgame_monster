/**
 * 权限规则预设：对齐 app/agent_presets.py。
 *
 * 设计原则：
 * - 预设只写「规则」，不碰命令白名单、秘密文件护栏等硬边界；
 * - 三档覆盖日常开发 / 谨慎 / 只读审查；
 * - 写入是覆盖式的，应用前先把旧文件备份成 .bak，避免手写规则被误删。
 */
import {
  copyFileSync, mkdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { globalRulesPath } from "./agent/rules.ts";

type Dict = Record<string, unknown>;

interface Preset {
  name: string;
  desc: string;
  rules: Dict;
}

const PRESETS: Record<string, Preset> = {
  standard: {
    name: "标准开发",
    desc: "测试 / 构建 / 本地 Git 提交放行；装依赖、推送、改历史才问",
    rules: {
      allow: ["docs/**", "README.md"],
      ask: [],
      deny: [],
      commands: {
        allow: [
          "python -m pytest*", "pytest*",
          "python *", "python3 *", "py *",
          "node *", "npm run *", "npm test*",
          "pnpm *", "yarn *", "bun *",
          "go test*", "go build*", "go vet*",
          "cargo test*", "cargo build*", "cargo check*",
          "mvn test*", "mvn package*", "gradle *", "gradlew *",
          "dotnet build*", "dotnet test*",
          "make*", "cmake *",
          "git status*", "git log*", "git diff*",
          "git add*", "git commit*",
          "ruff check*", "ruff format*",
        ],
        ask: [
          "pip install*", "pip3 install*", "python -m pip*",
          "npm install*", "npx *", "pnpm install*", "yarn add*",
          "go get*", "go install*", "cargo add*", "cargo install*",
          "dotnet add*", "dotnet restore*",
          "git push*", "git reset*", "git clean*",
          "git checkout*", "git switch*", "git rebase*",
        ],
        deny: [],
      },
    },
  },
  cautious: {
    name: "谨慎",
    desc: "任何写入和命令都先问你",
    rules: {
      allow: [],
      ask: ["**"],
      deny: [],
      commands: { allow: [], ask: ["*"], deny: [] },
    },
  },
  readonly: {
    name: "只读审查",
    desc: "只允许读取与搜索；写入和命令一律拒绝",
    rules: {
      allow: [],
      ask: [],
      deny: ["**"],
      commands: { allow: [], ask: [], deny: ["*"] },
    },
  },
};

/** 给前端下拉 / 按钮用的预设清单（保持声明顺序）。 */
export function presetNames(): Dict[] {
  return Object.entries(PRESETS).map(([id, v]) => ({
    id, name: v.name, desc: v.desc, rules: v.rules,
  }));
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function stamp(): string {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
    + `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function backup(path: string): string {
  const bak = `${path}.${stamp()}.bak`;
  try {
    copyFileSync(path, bak);
    return bak;
  } catch {
    return "";
  }
}

/** 把预设写入全局规则文件；返回 [path, 备份路径或空串]。未知预设抛错。 */
export function applyPreset(preset: unknown): [string, string] {
  const key = String(preset ?? "").trim().toLowerCase();
  const item = PRESETS[key];
  if (!item) throw new Error("未知预设：" + String(preset ?? ""));
  const path = globalRulesPath();
  mkdirSync(dirname(path), { recursive: true });
  const bak = isFile(path) ? backup(path) : "";
  writeFileSync(path, JSON.stringify(item.rules, null, 2) + "\n", "utf8");
  return [path, bak];
}

/** 删除全局规则文件（等同于「不设全局规则」）；返回 [path, 备份路径]。 */
export function clearPreset(): [string, string] {
  const path = globalRulesPath();
  if (!isFile(path)) return [path, ""];
  const bak = backup(path);
  try {
    rmSync(path, { force: true });
  } catch {
    /* ignore */
  }
  return [path, bak];
}
