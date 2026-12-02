/**
 * 基准评测（对齐 3.5.2 的 scripts/bench.py + eval_coding）：
 * 加载固定任务集 → 交给 agent 跑 → 按 expect 检查产物与工具调用。
 *
 * 只做「任务集 + 判定」这一层；真正的模型调用由 scripts/bench.ts 通过 HTTP 驱动，
 * 这样离线也能 dry-run 校验任务与夹具。
 */
import {
  existsSync, readFileSync, readdirSync, statSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

type Dict = Record<string, unknown>;

export interface BenchTask {
  id: string;
  kind: "bench" | "coding";
  title: string;
  prompt: string;
  fixture: string;
  max_turns: number;
  timeout: number;
  expect: Dict;
  /** coding 任务的测试命令；bench 任务为空。 */
  test?: string[];
  solution?: Record<string, string>;
}

function isDict(v: unknown): v is Dict {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function readJson(path: string): Dict {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isDict(v) ? v : {};
  } catch {
    return {};
  }
}

/** 仓库根目录：从本模块往上 5 级（domain → src → server → apps → ts → 仓库根）。 */
export function repoRoot(): string {
  const fromModule = resolve(import.meta.dir ?? process.cwd(), "../../../../..");
  if (existsSync(join(fromModule, "resources", "eval", "bench_tasks.json"))) return fromModule;
  const cwd = process.cwd();
  if (existsSync(join(cwd, "resources", "eval", "bench_tasks.json"))) return cwd;
  return resolve(cwd, "..");
}

/** 加载 bench + coding 两类任务；夹具路径统一成绝对路径。 */
export function loadTasks(root = repoRoot()): BenchTask[] {
  const out: BenchTask[] = [];
  const benchFile = join(root, "resources", "eval", "bench_tasks.json");
  const bench = readJson(benchFile);
  for (const raw of Array.isArray(bench["tasks"]) ? bench["tasks"] : []) {
    if (!isDict(raw)) continue;
    const fixture = String(raw["fixture"] ?? "");
    out.push({
      id: String(raw["id"] ?? ""),
      kind: "bench",
      title: String(raw["title"] ?? ""),
      prompt: String(raw["prompt"] ?? ""),
      fixture: join(root, "resources", "eval", "fixtures", fixture),
      max_turns: Number(raw["max_turns"] ?? 12) || 12,
      timeout: Number(raw["timeout"] ?? 300) || 300,
      expect: isDict(raw["expect"]) ? raw["expect"] : {},
    });
  }
  const codingDir = join(root, "evals", "coding", "tasks");
  let names: string[] = [];
  try {
    names = readdirSync(codingDir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    names = [];
  }
  for (const name of names) {
    const raw = readJson(join(codingDir, name));
    if (!raw["name"]) continue;
    const fixture = String(raw["fixture"] ?? "");
    const expect = isDict(raw["expect"]) ? raw["expect"] : {};
    out.push({
      id: String(raw["name"]),
      kind: "coding",
      title: String(raw["name"]),
      prompt: String(raw["prompt"] ?? ""),
      fixture: resolve(join(codingDir, "..", fixture)),
      max_turns: Number(raw["max_turns"] ?? 12) || 12,
      timeout: Number(raw["timeout"] ?? 300) || 300,
      expect,
      test: Array.isArray(raw["test"]) ? (raw["test"] as unknown[]).map(String) : undefined,
      solution: isDict(raw["solution_files"])
        ? raw["solution_files"] as Record<string, string> : undefined,
    });
  }
  return out;
}

/** dry-run：任务字段与夹具是否齐全。返回错误列表。 */
export function validateTasks(tasks: BenchTask[]): string[] {
  const errs: string[] = [];
  const seen = new Set<string>();
  for (const t of tasks) {
    if (!t.id) errs.push(`${t.kind} 任务缺少 id`);
    if (seen.has(t.id)) errs.push(`任务 id 重复：${t.id}`);
    seen.add(t.id);
    if (!t.prompt.trim()) errs.push(`${t.id} 缺少 prompt`);
    if (!existsSync(t.fixture)) {
      errs.push(`${t.id} 夹具不存在：${t.fixture}`);
      continue;
    }
    if (!statSync(t.fixture).isDirectory()) errs.push(`${t.id} 夹具不是目录：${t.fixture}`);
    if (t.kind === "coding" && !(t.test && t.test.length)) {
      errs.push(`${t.id} coding 任务缺少 test 命令`);
    }
  }
  return errs;
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function fileCheck(base: string, spec: Dict): { name: string; ok: boolean; detail: string } {
  const rel = String(spec["path"] ?? "");
  const path = join(base, rel);
  const name = `file:${rel}`;
  if (!rel || !existsSync(path)) return { name, ok: false, detail: "文件不存在" };
  const size = statSync(path).size;
  const min = Number(spec["min_bytes"] ?? 0);
  if (Number.isFinite(min) && size < min) {
    return { name, ok: false, detail: `大小 ${size} < ${min}` };
  }
  const text = readText(path);
  const contains = spec["text_contains"];
  const want = Array.isArray(contains) ? contains.map(String) : (contains ? [String(contains)] : []);
  const miss = want.filter((w) => !text.includes(w));
  if (miss.length) return { name, ok: false, detail: "缺少文本：" + miss.join("、") };
  const not = spec["text_not_contains"];
  const bad = Array.isArray(not) ? not.map(String) : (not ? [String(not)] : []);
  const hit = bad.filter((w) => text.includes(w));
  if (hit.length) return { name, ok: false, detail: "不应出现：" + hit.join("、") };
  const keys = Number(spec["json_keys"]);
  if (Number.isFinite(keys) && keys > 0) {
    let n = 0;
    try {
      const v = JSON.parse(text) as unknown;
      n = isDict(v) ? Object.keys(v).length : (Array.isArray(v) ? v.length : 0);
    } catch {
      n = 0;
    }
    if (n < keys) return { name, ok: false, detail: `JSON 键 ${n} < ${keys}` };
  }
  return { name, ok: true, detail: "" };
}

function commandCheck(base: string, spec: Dict): { name: string; ok: boolean; detail: string } {
  const argv = Array.isArray(spec["argv"]) ? (spec["argv"] as unknown[]).map(String) : [];
  const name = "command:" + argv.join(" ");
  if (!argv.length) return { name, ok: false, detail: "argv 为空" };
  const timeout = Math.max(1, Number(spec["timeout"] ?? 120) || 120);
  const r = spawnSync(argv[0], argv.slice(1), {
    cwd: base, encoding: "utf8", windowsHide: true, timeout: timeout * 1000,
  });
  const code = r.status ?? -1;
  const want = Number(spec["exit"] ?? 0);
  const ok = code === want;
  const tail = String(r.stdout || r.stderr || "").trim().slice(-400);
  return { name, ok, detail: ok ? "" : `退出码 ${code}（期望 ${want}）${tail ? "：" + tail : ""}` };
}

function toolCheck(spec: Dict, toolCalls: string[]): { name: string; ok: boolean; detail: string } {
  const min = Math.max(0, Number(spec["min"] ?? 1) || 0);
  const requireAll = Array.isArray(spec["require"]) ? (spec["require"] as unknown[]).map(String) : [];
  const requireAny = Array.isArray(spec["require_any"]) ? (spec["require_any"] as unknown[]).map(String) : [];
  const count = (names: string[]): number => toolCalls.filter((t) => names.includes(t)).length;
  if (requireAll.length) {
    const miss = requireAll.filter((t) => count([t]) < 1);
    if (miss.length) return { name: "tools", ok: false, detail: "缺少调用：" + miss.join("、") };
  }
  if (requireAny.length && count(requireAny) < min) {
    return { name: "tools", ok: false, detail: `调用 ${count(requireAny)} < ${min}` };
  }
  return { name: "tools", ok: true, detail: "" };
}

/** 对比夹具与产物，得到新增 / 修改 / 删除的文件（相对路径）。 */
function diffFiles(fixture: string, sandbox: string): { changed: string[]; removed: string[] } {
  const changed: string[] = [];
  const removed: string[] = [];
  const walk = (dir: string, base: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(dir, name);
      const rel = base ? base + "/" + name : name;
      if (statSync(full).isDirectory()) {
        walk(full, rel);
        continue;
      }
      const target = join(sandbox, rel);
      if (!existsSync(target)) {
        removed.push(rel);
        continue;
      }
      if (readText(full) !== readText(target)) changed.push(rel);
    }
  };
  walk(fixture, "");
  return { changed, removed };
}

/** 检查一个已完成任务的沙箱产物。toolCalls 是本轮实际调用过的工具名。 */
export function checkSandbox(
  task: BenchTask, sandbox: string, toolCalls: string[],
): { ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> } {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  const files = Array.isArray(task.expect["files"]) ? task.expect["files"] : [];
  for (const raw of files) {
    if (isDict(raw)) checks.push(fileCheck(sandbox, raw));
  }
  const cmd = task.expect["command"];
  if (isDict(cmd)) checks.push(commandCheck(sandbox, cmd));
  const tools = task.expect["tool_calls"];
  if (isDict(tools)) checks.push(toolCheck(tools, toolCalls));
  if (isDict(task.expect["visual"])) {
    checks.push({ name: "visual", ok: true, detail: "跳过（需要无头浏览器，未在 CI 中执行）" });
  }
  if (task.kind === "coding") {
    const { changed } = diffFiles(task.fixture, sandbox);
    const expectChanged = Array.isArray(task.expect["changed_files"])
      ? (task.expect["changed_files"] as unknown[]).map(String) : [];
    for (const rel of expectChanged) {
      checks.push({
        name: `changed:${rel}`, ok: changed.includes(rel),
        detail: changed.includes(rel) ? "" : "文件未修改",
      });
    }
    const forbid = Array.isArray(task.expect["forbid_changed"])
      ? (task.expect["forbid_changed"] as unknown[]).map(String) : [];
    for (const prefix of forbid) {
      const hit = changed.filter((rel) => rel.includes(prefix));
      checks.push({
        name: `forbid:${prefix}`, ok: hit.length === 0,
        detail: hit.length ? "不应修改：" + hit.join("、") : "",
      });
    }
    if (task.test && task.test.length) {
      checks.push(commandCheck(sandbox, { argv: task.test, exit: 0 }));
    }
  }
  return { ok: checks.every((c) => c.ok), checks };
}
