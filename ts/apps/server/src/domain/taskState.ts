/**
 * 会话级任务状态（Task Ledger）：对齐 app/task_state.py。
 *
 * 压缩摘要会丢细节，但「为什么做、做到什么算完成、刚改了哪些文件、哪些错误
 * 还没解决」不能丢；这些字段单独存进会话，压缩时原样保留，每轮以紧凑文本注入。
 */
type Dict = Record<string, unknown>;

const MAX_FILES = 12;
const MAX_ERRORS = 6;
const MAX_DECISIONS = 8;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function arrOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function ledgerOf(s: unknown): Dict {
  if (!isDict(s)) return {};
  let led = s["task_ledger"];
  if (!isDict(led)) {
    led = {};
    s["task_ledger"] = led;
  }
  return led as Dict;
}

export function setGoal(s: unknown, text: unknown): void {
  const led = ledgerOf(s);
  const txt = String(text ?? "").trim();
  if (!txt) return;
  led["goal"] = txt.slice(0, 2000);
  led["goal_at"] = Date.now() / 1000;
}

export function setAcceptance(s: unknown, criteria: unknown): void {
  const led = ledgerOf(s);
  const items: string[] = [];
  for (const c of arrOf(criteria)) {
    if (isDict(c)) {
      const txt = String(c["text"] ?? "").trim();
      if (txt) items.push(txt.slice(0, 200));
    } else {
      const txt = String(c ?? "").trim();
      if (txt) items.push(txt.slice(0, 200));
    }
  }
  led["acceptance"] = items.slice(0, 20);
}

export function setPlan(s: unknown, plan: unknown): void {
  const led = ledgerOf(s);
  if (isDict(plan) && Array.isArray(plan["steps"])) {
    const steps: Dict[] = [];
    for (const it of (plan["steps"] as unknown[]).slice(0, 30)) {
      if (isDict(it)) {
        steps.push({
          text: String(it["text"] ?? "").slice(0, 200),
          status: String(it["status"] ?? ""),
        });
      }
    }
    led["plan"] = steps;
  }
}

export function noteWrite(s: unknown, path: unknown): void {
  const led = ledgerOf(s);
  const p = String(path ?? "").trim();
  if (!p) return;
  let files = arrOf(led["recent_files"]).filter((x) => x !== p);
  files.push(p);
  led["recent_files"] = files.slice(-MAX_FILES);
}

export function noteError(s: unknown, text: unknown): void {
  const led = ledgerOf(s);
  const t = String(text ?? "").trim();
  if (!t) return;
  let errs = arrOf(led["open_errors"]).filter((x) => x !== t);
  errs.push(t.slice(0, 300));
  led["open_errors"] = errs.slice(-MAX_ERRORS);
}

export function clearError(s: unknown, text = ""): void {
  const led = ledgerOf(s);
  if (!text) {
    led["open_errors"] = [];
    return;
  }
  const t = String(text).trim();
  led["open_errors"] = arrOf(led["open_errors"]).filter((x) => x !== t);
}

export function noteDecision(s: unknown, text: unknown): void {
  const led = ledgerOf(s);
  const t = String(text ?? "").trim();
  if (!t) return;
  let ds = arrOf(led["decisions"]).filter((x) => x !== t);
  ds.push(t.slice(0, 300));
  led["decisions"] = ds.slice(-MAX_DECISIONS);
}

export function noteAssetManifest(s: unknown, summary: unknown): void {
  const led = ledgerOf(s);
  const t = String(summary ?? "").trim();
  if (t) {
    led["asset_manifest"] = t.slice(0, 2000);
    led["asset_at"] = Date.now() / 1000;
  }
}

export function noteVisualBaseline(s: unknown, path: unknown, metrics: unknown = null): void {
  const led = ledgerOf(s);
  const p = String(path ?? "").trim();
  if (!p) return;
  let items = arrOf(led["visual_baselines"]).filter(
    (x) => !(isDict(x) && x["path"] === p),
  );
  items.push({
    path: p,
    metrics: isDict(metrics) ? { ...metrics } : {},
    at: Date.now() / 1000,
  });
  led["visual_baselines"] = items.slice(-8);
}

/** 给模型看的紧凑任务状态；没有内容时返回空串。 */
export function text(s: unknown, maxChars = 2000): string {
  const led = ledgerOf(s);
  const lines: string[] = [];
  if (led["goal"]) lines.push("目标：" + String(led["goal"]).slice(0, 600));
  const acc = arrOf(led["acceptance"]);
  if (acc.length) lines.push("验收：" + acc.slice(0, 8).map(String).join("；"));
  const plan = arrOf(led["plan"]);
  if (plan.length) {
    const items: string[] = [];
    for (const it of plan.slice(0, 10)) {
      if (!isDict(it)) continue;
      const marks: Record<string, string> = { done: "✓", doing: "…", pending: "○" };
      const mark = marks[String(it["status"] ?? "")] ?? "○";
      items.push(`${mark} ${String(it["text"] ?? "")}`);
    }
    if (items.length) lines.push("计划：" + items.join("；"));
  }
  const files = arrOf(led["recent_files"]);
  if (files.length) lines.push("最近改动：" + files.slice(-6).map(String).join("、"));
  const errs = arrOf(led["open_errors"]);
  if (errs.length) lines.push("未解决：" + errs.slice(-4).map(String).join("；"));
  if (led["asset_manifest"]) lines.push("素材：" + String(led["asset_manifest"]).slice(0, 500));
  const vb = arrOf(led["visual_baselines"]);
  if (vb.length) {
    const names: string[] = [];
    for (const it of vb.slice(-3)) {
      if (!isDict(it)) continue;
      const p = String(it["path"] ?? "");
      if (p) names.push(p);
    }
    if (names.length) lines.push("视觉基线：" + names.join("、"));
  }
  const ds = arrOf(led["decisions"]);
  if (ds.length) lines.push("关键决策：" + ds.slice(-4).map(String).join("；"));
  if (!lines.length) return "";
  const out = "【任务状态】\n" + lines.map((ln) => "- " + ln).join("\n");
  return out.slice(0, maxChars);
}

/** 清空台账（新目标 = 旧台账作废）。 */
export function reset(s: unknown): void {
  if (!isDict(s)) return;
  s["task_ledger"] = {};
}
