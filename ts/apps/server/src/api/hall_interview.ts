/**
 * 功能大厅：模拟面试 API（自注册路由）。
 * 对齐 app/api/hall_interview.py，全部 POST：
 * resume/parse · resume/analyze · resume/build · resume/import · resume/guide ·
 * career/guide · career/plan · resume/polish · jd/match · questions · drill ·
 * start · turn · report
 */
import { Buffer } from "node:buffer";
import { basename } from "node:path";
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { extract as extractDoc } from "../domain/docparse.ts";
import {
  INTERVIEW_TYPES,
  InterviewError,
  analyzeResume,
  buildResume,
  careerPlan,
  evaluateAnswer,
  extractProfile,
  finishSession,
  guideTurn,
  interviewTurn,
  matchJd,
  polishResume,
  presetQuestions,
  startSession,
} from "../domain/interview.ts";

type Dict = Record<string, unknown>;

const MAX_FILE_BYTES = 8 * 1024 * 1024;

function fail(msg: string, code = 400, req?: Request): Response {
  return jsonResponse({ ok: false, error: msg }, code, req);
}

function errOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function toInt(v: unknown, def: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : def;
}

route("/api/hall/interview/resume/parse")(async (h) => {
  const body = await h.body();
  const name = basename(String(body["name"] || "resume.txt"));
  const data = body["data"] ?? "";
  if (!data) return fail("没有收到文件内容", 400, h.req);
  // Python 的 b64decode(validate=False) 会丢弃非字母表字符；这里保持同样的宽松度
  const cleaned = String(data).replace(/[^A-Za-z0-9+/=]/g, "");
  if (cleaned.length % 4 === 1) return fail("文件内容不是合法的 base64", 400, h.req);
  const raw = Buffer.from(cleaned, "base64");
  if (!raw.length) return fail("文件为空", 400, h.req);
  if (raw.length > MAX_FILE_BYTES) return fail("文件超过 8 MB，请压缩后再试", 400, h.req);
  let text = "";
  let warn = "";
  try {
    const out = await extractDoc(name, new Uint8Array(raw));
    text = (out.text ?? "").trim();
    warn = out.warn;
  } catch (e) {
    return fail(`解析失败：${errOf(e)}`, 500, h.req);
  }
  if (!text) {
    return fail(warn || "没有解析出文本；如果是扫描版 PDF，请直接粘贴简历文字", 400, h.req);
  }
  return jsonResponse({ ok: true, name, text, chars: text.length, warn: warn || "" }, 200, h.req);
});

route("/api/hall/interview/resume/analyze")(async (h) => {
  const body = await h.body();
  try {
    const out = await analyzeResume(body["text"], String(body["role"] ?? ""), String(body["jd"] ?? ""));
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof InterviewError) return fail(e.message, 400, h.req);
    return fail(`简历分析失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/interview/resume/build")(async (h) => {
  const body = await h.body();
  try {
    const out = await buildResume(
      body["profile"], String(body["role"] ?? ""), String(body["jd"] ?? ""),
      body["qa"], body["facts"],
    );
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof InterviewError) return fail(e.message, 400, h.req);
    return fail(`简历生成失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/interview/resume/import")(async (h) => {
  const body = await h.body();
  try {
    const out = await extractProfile(body["text"]);
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof InterviewError) return fail(e.message, 400, h.req);
    return fail(`整理失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/interview/resume/guide")(async (h) => {
  const body = await h.body();
  try {
    const out = await guideTurn("resume", body);
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return fail(`访谈失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/interview/career/guide")(async (h) => {
  const body = await h.body();
  try {
    const out = await guideTurn("career", body);
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return fail(`盘点失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/interview/career/plan")(async (h) => {
  const body = await h.body();
  try {
    const out = await careerPlan(body);
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof InterviewError) return fail(e.message, 400, h.req);
    return fail(`生成职业规划失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/interview/resume/polish")(async (h) => {
  const body = await h.body();
  try {
    const out = await polishResume(
      body["text"], String(body["role"] ?? ""), String(body["mode"] ?? "impact"),
    );
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof InterviewError) return fail(e.message, 400, h.req);
    return fail(`简历润色失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/interview/jd/match")(async (h) => {
  const body = await h.body();
  try {
    const out = await matchJd(
      body["text"], body["jd"], String(body["role"] ?? ""),
    );
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof InterviewError) return fail(e.message, 400, h.req);
    return fail(`JD 匹配失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/interview/questions")(async (h) => {
  const body = await h.body();
  const n = toInt(body["n"] ?? 12, 12);
  const items = presetQuestions(
    String(body["type"] || "mixed"),
    String(body["lang"] || "zh"),
    n,
    Boolean(body["shuffle"]),
  );
  return jsonResponse({ ok: true, items, types: INTERVIEW_TYPES }, 200, h.req);
});

route("/api/hall/interview/drill")(async (h) => {
  const body = await h.body();
  try {
    const out = await evaluateAnswer(
      body["question"], body["answer"], String(body["lang"] || "zh"),
      String(body["tip"] ?? ""),
    );
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof InterviewError) return fail(e.message, 400, h.req);
    return fail(`点评失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/interview/start")(async (h) => {
  const body = await h.body();
  const config = body["config"];
  try {
    const out = await startSession(
      config && typeof config === "object" && !Array.isArray(config) ? config as Dict : body,
    );
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return fail(`开始面试失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/interview/turn")(async (h) => {
  const body = await h.body();
  try {
    const out = await interviewTurn(
      body["session_id"], body["answer"], body["duration_ms"], Boolean(body["skip"]),
    );
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof InterviewError) return fail(e.message, 400, h.req);
    return fail(`提交回答失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/interview/report")(async (h) => {
  const body = await h.body();
  try {
    const out = await finishSession(body["session_id"]);
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof InterviewError) return fail(e.message, 400, h.req);
    return fail(`生成复盘报告失败：${errOf(e)}`, 500, h.req);
  }
});
