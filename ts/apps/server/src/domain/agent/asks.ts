/**
 * 向用户提问：对齐 app/agent/plan.py 的 new_asks / ask_meta / submit_answers /
 * dismiss_ask / wait_answers。
 *
 * 提问卡只活在内存里；超时 / 被停止后返回 None，调用方按「未回答」继续。
 */
type Dict = Record<string, unknown>;

export const MAX_ASKS = 6;
export const ASK_TIMEOUT = 600;

export interface AskOption {
  label: string;
  desc: string;
  recommended: boolean;
}

export interface AskItem {
  question: string;
  options: AskOption[];
  multiple: boolean;
  action?: boolean;
  detail?: string;
  items?: string[];
}

interface PendingAsk {
  qid: string;
  sid: string;
  questions: AskItem[];
  answers: string[] | null;
  /** 提问卡随回答提交的附件摘要（由 chat 在 waitAnswers 之后取走）。 */
  attachments: Dict | null;
  createdAt: number;
  timeout: number;
  expiresAt: number;
  /** 连接断开 / 主动停止：等待方立即按「未回答」继续。 */
  cancelled?: boolean;
}

const ASKS = new Map<string, PendingAsk>();

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function truthy(v: unknown): boolean {
  if (v === true) return true;
  return ["1", "true", "yes", "on"].includes(str(v).trim().toLowerCase());
}

/** 选项统一成 {label, desc, recommended}；兼容旧的纯字符串写法。 */
export function normalizeOptions(raw: unknown): AskOption[] {
  const out: AskOption[] = [];
  const items = Array.isArray(raw) ? raw.slice(0, 6) : [];
  for (const o of items) {
    let label: string;
    let desc = "";
    let rec = false;
    if (isDict(o)) {
      label = str(o["label"] || o["text"]).trim();
      desc = str(o["desc"] || o["detail"]).trim();
      rec = Boolean(o["recommended"]);
    } else {
      label = str(o).trim();
    }
    if (!label) continue;
    out.push({ label: label.slice(0, 200), desc: desc.slice(0, 400), recommended: rec });
  }
  return out;
}

/** 登记一组提问；返回 [qid, 规范化后的问题列表]。 */
export function newAsks(
  sid: string,
  questions: unknown[],
  timeout: number | null = null,
): [string, AskItem[]] {
  let tmo = Math.trunc(Number(timeout ?? ASK_TIMEOUT));
  if (!Number.isFinite(tmo)) tmo = ASK_TIMEOUT;
  tmo = Math.max(0, Math.min(3600, tmo));
  const now = Date.now() / 1000;
  const clean: AskItem[] = [];
  for (const itRaw of questions ?? []) {
    const it = typeof itRaw === "string" ? { question: itRaw } : itRaw;
    if (!isDict(it)) continue;
    let q = str(it["question"]).trim();
    if (!q) continue;
    const opts = normalizeOptions(it["options"]);
    const multiple = truthy(it["multiple"]);
    if (multiple && !q.includes("多选")) q += "（多选）";
    const item: AskItem = { question: q, options: opts, multiple };
    if (truthy(it["action"])) {
      const raw = it["items"];
      const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
      item.action = true;
      item.detail = str(it["detail"]).trim().slice(0, 400);
      item.items = list.map((x) => str(x).trim().slice(0, 200)).filter(Boolean).slice(0, 8);
      item.options = [];
    }
    clean.push(item);
    if (clean.length >= MAX_ASKS) break;
  }
  const qid = "q_" + randomHex(10);
  ASKS.set(qid, {
    qid,
    sid,
    questions: clean,
    answers: null,
    attachments: null,
    createdAt: now,
    timeout: tmo,
    expiresAt: tmo > 0 ? now + tmo : 0,
  });
  return [qid, clean];
}

export function askMeta(qid: unknown): PendingAsk | null {
  return ASKS.get(str(qid)) ?? null;
}

/** 仍在等用户回答的提问（断线 / 刷新后重建提问卡用）。 */
export function pendingAsks(sid?: unknown): Dict[] {
  const want = str(sid).trim();
  const now = Date.now() / 1000;
  const rows: Dict[] = [];
  for (const [qid, item] of ASKS) {
    if (item.answers !== null) continue;
    if (item.expiresAt && item.expiresAt < now) continue;
    if (want && item.sid !== want) continue;
    rows.push({
      kind: "ask", sid: item.sid, qid, questions: item.questions,
      expires_at: item.expiresAt, at: item.createdAt,
    });
  }
  rows.sort((a, b) => Number(a["at"] ?? 0) - Number(b["at"] ?? 0));
  return rows;
}

/** 取消某会话还在等待的提问（连接断开 / 停止时用）；返回被取消的 qid。 */
export function cancelPendingAsks(sid?: unknown): string[] {
  const want = str(sid).trim();
  const out: string[] = [];
  for (const [qid, item] of ASKS) {
    if (item.answers !== null) continue;
    if (want && item.sid !== want) continue;
    item.cancelled = true;
    out.push(qid);
  }
  return out;
}

/** 用户点「让 AI 自己决定」：按给定说明唤醒等待。 */
export function dismissAsk(qid: unknown, note = "（由 AI 自行决定）"): boolean {
  const item = ASKS.get(str(qid));
  if (!item) return false;
  const n = Math.max(1, item.questions.length);
  item.answers = new Array(n).fill(str(note) || "（由 AI 自行决定）");
  return true;
}

/** 提交整组回答（与问题一一对应；未答的传空串）。 */
export function submitAnswers(
  qid: unknown,
  answers: unknown,
  attachments: Dict | null = null,
): boolean {
  const item = ASKS.get(str(qid));
  if (!item) return false;
  let list: unknown[];
  if (answers === null || answers === undefined || typeof answers === "string") list = [answers];
  else if (Array.isArray(answers)) list = answers;
  else list = [answers];
  item.answers = list.map((a) => (a === null || a === undefined ? "" : String(a)));
  if (attachments) item.attachments = attachments;
  return true;
}

/** 等待用户回答整组提问；超时 / 被停止时 answers 为 null。 */
export async function waitAnswers(
  qid: string,
  stop?: { isSet(): boolean } | null,
  timeout: number | null = null,
): Promise<{ answers: string[] | null; attachments: Dict | null }> {
  const item = ASKS.get(qid);
  if (!item) return { answers: null, attachments: null };
  const limit = timeout === null ? item.timeout : timeout;
  const deadline = limit > 0 ? Date.now() + limit * 1000 : null;
  while (deadline === null || Date.now() < deadline) {
    if (item.answers !== null) break;
    if (item.cancelled) break;
    if (stop?.isSet()) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  ASKS.delete(qid);
  return {
    answers: item.cancelled ? null : item.answers,
    attachments: item.attachments,
  };
}

function randomHex(n: number): string {
  const bytes = new Uint8Array(Math.ceil(n / 2));
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("hex").slice(0, n);
}
