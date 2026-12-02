/**
 * 模拟面试 API 验证（TS 单侧）：本地题库 / 文件解析 / 无密钥降级 / 桩模型 AI 路径 /
 * 会话闭环（start → turn → report）。LLM 用进程内桩服务器。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/hall-interview-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "interview-token";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-interview-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
const configPath = resolve(dataDir, "config.json");

writeFileSync(configPath, JSON.stringify({ chat_api_key: "" }, null, 2), "utf8");

/** 生成最小合法 PDF。 */
function makePdf(lines: string[]): Uint8Array {
  const content = lines.map((ln, i) =>
    `BT /F1 18 Tf 72 ${720 - i * 28} Td (${ln}) Tj ET`).join("\n");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
      + "/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

function b64(bytes: Uint8Array | string): string {
  return Buffer.from(bytes as never).toString("base64");
}

let mode: "json" | "garbage" = "json";

/** 桩模型：按 system 提示词识别能力，返回对应 JSON。 */
const stub = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.json() as Dict;
    const messages = (body["messages"] as Dict[]) ?? [];
    const system = messages.filter((m) => m["role"] === "system")
      .map((m) => String(m["content"] ?? "")).join("\n");
    const users = messages.filter((m) => m["role"] === "user");
    const user = String(users[users.length - 1]?.["content"] ?? "");
    if (mode === "garbage") {
      return Response.json({ choices: [{ message: { content: "这不是 JSON。" } }] });
    }
    let out: Dict;
    if (system.includes("简历顾问")) {
      out = {
        overall: 88,
        summary: "AI 总结",
        dimensions: [
          { name: "完整度", score: 90, comment: "完整" },
          { name: "结构清晰", score: 86, comment: "清晰" },
          { name: "成果量化", score: 80, comment: "数字少" },
          { name: "岗位匹配", score: 92, comment: "匹配" },
          { name: "表达专业", score: 90, comment: "专业" },
        ],
        highlights: ["亮点一"],
        issues: [{ severity: "high", section: "项目", quote: "x", problem: "缺数字", fix: "补数字" }],
        missing: ["实习"],
        keywords: ["Python"],
      };
    } else if (system.includes("简历撰写教练")) {
      out = {
        resume_markdown: "# AI 简历\n\n- 负责数据清洗",
        followups: ["补一个数字"],
        gaps: [{ section: "projects", need: "缺结果数字" }],
        used_facts: ["事实一条"],
        warnings: ["需确认"],
      };
    } else if (system.includes("简历信息整理助手")) {
      out = {
        basic: "李四", education: "北京大学", experience: "",
        projects: "", skills: "Python", extra: "", warnings: ["核对"],
      };
    } else if (system.includes("简历润色师")) {
      out = {
        summary: "AI 润色",
        bullets: [{ original: "负责数据", rewritten: "主导数据清洗", reason: "动词开头" }],
        resume_markdown: "# 简历",
        warnings: ["补数字"],
      };
    } else if (system.includes("招聘顾问")) {
      out = {
        match_score: 77, summary: "匹配", covered: [{ keyword: "Python", evidence: "项目" }],
        missing: [{ keyword: "SQL", suggestion: "补一条证据" }], questions: ["问 1"],
      };
    } else if (system.includes("简历访谈教练")) {
      out = {
        question: "你如何量化这个项目的成果？", section: "projects",
        examples: ["提升了 30%"], why: "需要数字",
        facts: { projects: ["负责数据清洗"] }, hint: "", done: false, summary: "",
      };
    } else if (system.includes("职业生涯规划教练")) {
      out = {
        summary: "AI 规划",
        directions: [{
          name: "数据分析", one_liner: "用数据做决策", fit: 85, why: ["关键词命中"],
          entry_roles: ["分析师"], skills: ["SQL"], path: [{ stage: "0-1 年", focus: "取数", milestones: ["m"] }],
          risks: ["停留在取数"], verify_actions: ["做一份报告"],
        }],
        comparison: [{
          name: "数据分析", fit: 85, entry_difficulty: "中", growth: "体系",
          gap: "SQL", verify_cost: "1 周",
        }],
        selected: {
          name: "数据分析", gaps: [{ have: "h", need: "n", action: "a" }],
          plan: [{ period: "3个月", goals: ["g"], outputs: ["o"], checks: ["c"] }],
          search_keywords: ["数据分析"],
        },
        questions_for_user: ["更看重成长还是稳定？"],
      };
    } else if (system.includes("资深面试官")) {
      out = {
        questions: [
          { question: "AI 问题一", focus: "考察点", tip: "提示一" },
          { question: "AI 问题二", focus: "", tip: "" },
        ],
      };
    } else if (system.includes("正在面试候选人")) {
      const answer = user.split("候选人刚才的回答：").pop() ?? "";
      out = {
        score: 88, feedback: "结构清楚，有具体细节。",
        followup: answer.includes("第一题") ? "请补充一个具体数字。" : "",
      };
    } else if (system.includes("复盘报告")) {
      out = {
        overall: 86, summary: "AI 复盘",
        dimensions: [
          { name: "表达清晰", score: 90, comment: "清楚" },
          { name: "逻辑结构", score: 86, comment: "有结构" },
          { name: "专业能力", score: 82, comment: "够用" },
          { name: "岗位匹配", score: 88, comment: "匹配" },
          { name: "应变抗压", score: 84, comment: "稳定" },
        ],
        strengths: ["表达清楚"],
        improvements: [{ issue: "结构", evidence: "e", action: "按 STAR" }],
        per_question: [{ question: "q", score: 80, comment: "c", better_answer: "b" }],
        next_steps: ["重写低分题"],
      };
    } else if (system.includes("请点评候选人")) {
      out = {
        score: 91, comment: "回答不错", strengths: ["有例子"],
        improvements: ["补数字"], better_answer: "参考回答",
      };
    } else {
      out = {};
    }
    return Response.json({
      choices: [{ message: { role: "assistant", content: JSON.stringify(out) } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    });
  },
});

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: { ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
  stdout: "pipe",
  stderr: "inherit",
});

async function waitPort(): Promise<number> {
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const m = /serving (\d+)/.exec(buf);
    if (m) {
      reader.releaseLock();
      return Number(m[1]);
    }
  }
  throw new Error(`server 未就绪：\n${buf}`);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function post(base: string, path: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

const LONG_RESUME = [
  "教育背景",
  "- 深圳大学 数学与应用数学 2023.09-2027.06，GPA 3.6/4.0",
  "项目经历",
  "- 负责成绩表处理脚本，用 Python 处理 3 万条记录，整理时间从 2 小时降到 20 分钟",
  "技能",
  "- Python / SQL / Excel",
  "奖项",
  "- 校级奖学金",
].join("\n");

function writeConfig(withKey: boolean): void {
  const cfg = withKey
    ? {
      chat_api_key: "stub-key",
      chat_url: `http://127.0.0.1:${stub.port}/v1`,
      chat_model: "stub-model",
    }
    : { chat_api_key: "" };
  writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  // ---------------------------------------------------------------- 本地题库
  const q = await post(base, "/api/hall/interview/questions", { type: "hr", lang: "zh", n: 3 });
  const qItems = (q["items"] as Dict[]) ?? [];
  check("本地题库", q["ok"] === true && qItems.length === 3
    && qItems[0]["id"] === "hr-zh-1" && qItems[0]["category"] === "HR 行为面",
  JSON.stringify(q).slice(0, 200));
  check("题库类型表", (q["types"] as Dict)?.["stress"] === "压力面", JSON.stringify(q["types"]));

  const qEn = await post(base, "/api/hall/interview/questions", { type: "mixed", lang: "en", n: 2 });
  check("英文题库", String(((qEn["items"] as Dict[]) ?? [])[0]?.["question"]).startsWith("Tell me"),
    JSON.stringify(qEn).slice(0, 200));

  // ---------------------------------------------------------------- 文件解析
  const txt = await post(base, "/api/hall/interview/resume/parse", {
    name: "resume.txt", data: b64(strToU8(LONG_RESUME)),
  });
  check("解析 txt", txt["ok"] === true && String(txt["text"]).includes("深圳大学")
    && txt["chars"] === String(txt["text"]).length, JSON.stringify(txt).slice(0, 200));

  const docx = zipSync({
    "word/document.xml": strToU8(
      "<w:document><w:body><w:p><w:r><w:t>张三</w:t></w:r></w:p>"
      + "<w:p><w:r><w:t>教育背景</w:t></w:r></w:p></w:body></w:document>",
    ),
  });
  const docxOut = await post(base, "/api/hall/interview/resume/parse", {
    name: "resume.docx", data: b64(docx),
  });
  check("解析 docx", docxOut["ok"] === true
    && String(docxOut["text"]).includes("张三")
    && String(docxOut["text"]).includes("教育背景"), JSON.stringify(docxOut).slice(0, 200));

  const pdfOut = await post(base, "/api/hall/interview/resume/parse", {
    name: "resume.pdf", data: b64(makePdf(["Zhang San Resume", "Education and Projects"])),
  });
  check("解析 pdf", pdfOut["ok"] === true
    && String(pdfOut["text"]).includes("Zhang San Resume"), JSON.stringify(pdfOut).slice(0, 200));

  const noData = await post(base, "/api/hall/interview/resume/parse", { name: "a.txt" });
  check("缺文件内容", noData["__status"] === 400 && noData["error"] === "没有收到文件内容",
    JSON.stringify(noData));
  const badB64 = await post(base, "/api/hall/interview/resume/parse", { name: "a.txt", data: "X" });
  check("非法 base64", badB64["__status"] === 400
    && String(badB64["error"]).includes("base64"), JSON.stringify(badB64));
  const legacy = await post(base, "/api/hall/interview/resume/parse", {
    name: "a.doc", data: b64("abc"),
  });
  check("旧版 Office 拒绝", legacy["__status"] === 400
    && String(legacy["error"]).includes("旧版 Office"), JSON.stringify(legacy));

  // ---------------------------------------------------------------- 无密钥降级
  const shortAnalyze = await post(base, "/api/hall/interview/resume/analyze", { text: "太短" });
  check("简历太短", shortAnalyze["__status"] === 400
    && String(shortAnalyze["error"]).includes("至少粘贴 50"), JSON.stringify(shortAnalyze));

  const analyze = await post(base, "/api/hall/interview/resume/analyze", {
    text: LONG_RESUME, role: "数据分析",
  });
  check("本地简历分析", analyze["ok"] === true && analyze["degraded"] === true
    && (analyze["dimensions"] as Dict[]).length === 5
    && Number((analyze["stats"] as Dict)?.["chars"]) > 50, JSON.stringify(analyze).slice(0, 300));

  const build = await post(base, "/api/hall/interview/resume/build", {
    profile: LONG_RESUME, role: "数据分析",
  });
  check("本地简历生成", build["ok"] === true && build["degraded"] === true
    && String(build["resume_markdown"]).startsWith("# 简历")
    && String(build["resume_markdown"]).includes("深圳大学"), JSON.stringify(build).slice(0, 300));

  const buildEmpty = await post(base, "/api/hall/interview/resume/build", { profile: "" });
  check("简历生成缺信息", buildEmpty["__status"] === 400
    && String(buildEmpty["error"]).includes("请先填写"), JSON.stringify(buildEmpty));

  const imported = await post(base, "/api/hall/interview/resume/import", { text: LONG_RESUME });
  const importedProfile = (imported["profile"] as Dict) ?? {};
  check("本地拆栏目", imported["ok"] === true && imported["degraded"] === true
    && String(importedProfile["education"]).includes("深圳大学")
    && String(importedProfile["skills"]).includes("Python"), JSON.stringify(imported).slice(0, 300));

  const polish = await post(base, "/api/hall/interview/resume/polish", { text: LONG_RESUME });
  check("本地润色", polish["ok"] === true && polish["degraded"] === true
    && ((polish["bullets"] as Dict[]) ?? []).length > 0, JSON.stringify(polish).slice(0, 300));

  const jdShort = await post(base, "/api/hall/interview/jd/match", {
    text: LONG_RESUME, jd: "太短",
  });
  check("JD 太短", jdShort["__status"] === 400
    && String(jdShort["error"]).includes("完整的岗位 JD"), JSON.stringify(jdShort));

  const jd = await post(base, "/api/hall/interview/jd/match", {
    text: LONG_RESUME, jd: "需要熟悉 Python、SQL 与数据分析，有项目经验优先。",
  });
  check("本地 JD 匹配", jd["ok"] === true && jd["degraded"] === true
    && typeof jd["match_score"] === "number", JSON.stringify(jd).slice(0, 300));

  const guideResume = await post(base, "/api/hall/interview/resume/guide", { qa: [] });
  check("简历访谈先定岗位", guideResume["ok"] === true && guideResume["degraded"] === true
    && String(guideResume["question"]).includes("岗位或方向"), JSON.stringify(guideResume));

  const guideCareer = await post(base, "/api/hall/interview/career/guide", { qa: [] });
  check("职业盘点第一题", guideCareer["ok"] === true
    && String(guideCareer["question"]).includes("专业"), JSON.stringify(guideCareer));

  const careerEmpty = await post(base, "/api/hall/interview/career/plan", { qa: [] });
  check("职业规划缺信息", careerEmpty["__status"] === 400
    && String(careerEmpty["error"]).includes("先完成几道"), JSON.stringify(careerEmpty));

  const career = await post(base, "/api/hall/interview/career/plan", {
    qa: [{ q: "你做过什么？", a: "用 Python 做数据分析和报表，写过 SQL" }],
  });
  check("本地职业规划", career["ok"] === true && career["degraded"] === true
    && ((career["directions"] as Dict[]) ?? []).length >= 3, JSON.stringify(career).slice(0, 300));

  const drillShort = await post(base, "/api/hall/interview/drill", {
    question: "介绍一下自己", answer: "短",
  });
  check("点评回答太短", drillShort["__status"] === 400
    && String(drillShort["error"]).includes("至少写 10"), JSON.stringify(drillShort));

  const drill = await post(base, "/api/hall/interview/drill", {
    question: "介绍一下自己", answer: "我负责数据清洗，用 Python 处理 3 万条记录，时间缩短一半。",
  });
  check("本地点评", drill["ok"] === true && drill["degraded"] === true
    && Number(drill["score"]) >= 45, JSON.stringify(drill).slice(0, 300));

  // 会话：无模型时用本地题库，流程仍可走通
  const localStart = await post(base, "/api/hall/interview/start", {
    config: { role: "数据分析", type: "hr", count: 3, lang: "zh" },
  });
  const localSid = String(localStart["session_id"] ?? "");
  check("本地开始面试", localStart["ok"] === true && localStart["degraded"] === true
    && localStart["total"] === 3 && localSid.length === 12
    && String(localStart["question"]).length > 0, JSON.stringify(localStart).slice(0, 300));

  const turn1 = await post(base, "/api/hall/interview/turn", {
    session_id: localSid,
    answer: "我负责数据清洗，用 Python 处理 3 万条记录，把整理时间从 2 小时降到 20 分钟。",
    duration_ms: 30000,
  });
  check("本地回答评分", turn1["ok"] === true && turn1["degraded"] === true
    && Number(turn1["score"]) >= 45 && turn1["index"] === 1, JSON.stringify(turn1));

  const skip = await post(base, "/api/hall/interview/turn", { session_id: localSid, skip: true });
  check("跳过一题", skip["ok"] === true && skip["skipped"] === true
    && skip["score"] === null && skip["index"] === 2, JSON.stringify(skip));

  const turn3 = await post(base, "/api/hall/interview/turn", {
    session_id: localSid, answer: "第三题回答：我主导过的项目持续了三个月。",
  });
  check("最后一题结束", turn3["ok"] === true && turn3["done"] === true
    && turn3["question"] === "", JSON.stringify(turn3));

  const emptyAnswer = await post(base, "/api/hall/interview/turn", {
    session_id: localSid, answer: "   ",
  });
  check("空回答拒绝", emptyAnswer["__status"] === 400
    && emptyAnswer["error"] === "请先作答再提交", JSON.stringify(emptyAnswer));

  const localReport = await post(base, "/api/hall/interview/report", { session_id: localSid });
  const localExpr = (localReport["expression"] as Dict) ?? {};
  check("本地复盘", localReport["ok"] === true
    && (localReport["report"] as Dict)?.["degraded"] === true
    && Number(localExpr["speed"]) > 0, JSON.stringify(localReport).slice(0, 300));

  const localReport2 = await post(base, "/api/hall/interview/report", { session_id: localSid });
  check("复盘结果缓存", JSON.stringify(localReport2["report"]) === JSON.stringify(localReport["report"]));

  const missingSession = await post(base, "/api/hall/interview/turn", {
    session_id: "zzzzzzzzzzzz", answer: "随便答一下",
  });
  check("会话不存在", missingSession["__status"] === 400
    && String(missingSession["error"]).includes("不存在或已过期"), JSON.stringify(missingSession));

  // ---------------------------------------------------------------- 桩模型 AI 路径
  writeConfig(true);
  mode = "json";

  const aiAnalyze = await post(base, "/api/hall/interview/resume/analyze", {
    text: LONG_RESUME, role: "数据分析",
  });
  check("AI 简历分析", aiAnalyze["ok"] === true && aiAnalyze["degraded"] === false
    && aiAnalyze["overall"] === 88
    && Number((aiAnalyze["stats"] as Dict)?.["chars"]) > 0, JSON.stringify(aiAnalyze).slice(0, 300));

  const aiBuild = await post(base, "/api/hall/interview/resume/build", {
    profile: LONG_RESUME, role: "数据分析",
  });
  check("AI 简历生成", aiBuild["ok"] === true && aiBuild["degraded"] === false
    && String(aiBuild["resume_markdown"]).includes("AI 简历"), JSON.stringify(aiBuild).slice(0, 300));

  const aiImport = await post(base, "/api/hall/interview/resume/import", { text: LONG_RESUME });
  check("AI 拆栏目", aiImport["ok"] === true && aiImport["degraded"] === false
    && (aiImport["profile"] as Dict)?.["basic"] === "李四", JSON.stringify(aiImport).slice(0, 300));

  const aiPolish = await post(base, "/api/hall/interview/resume/polish", { text: LONG_RESUME });
  check("AI 润色", aiPolish["ok"] === true && aiPolish["degraded"] === false
    && ((aiPolish["bullets"] as Dict[]) ?? [])[0]?.["rewritten"] === "主导数据清洗",
  JSON.stringify(aiPolish).slice(0, 300));

  const aiJd = await post(base, "/api/hall/interview/jd/match", {
    text: LONG_RESUME, jd: "需要熟悉 Python、SQL 与数据分析，有项目经验优先。",
  });
  check("AI JD 匹配", aiJd["ok"] === true && aiJd["degraded"] === false
    && aiJd["match_score"] === 77, JSON.stringify(aiJd).slice(0, 300));

  const aiGuide = await post(base, "/api/hall/interview/resume/guide", {
    role: "数据分析", qa: [{ q: "教育背景？", a: "深圳大学 数学专业", f: "education" }],
  });
  const aiGuideProjects = (((aiGuide["facts"] as Dict) ?? {})["projects"] as string[]) ?? [];
  check("AI 访谈", aiGuide["ok"] === true && aiGuide["degraded"] === false
    && aiGuide["question"] === "你如何量化这个项目的成果？"
    && aiGuideProjects[0] === "负责数据清洗",
  JSON.stringify(aiGuide).slice(0, 300));

  const aiCareer = await post(base, "/api/hall/interview/career/plan", {
    qa: [{ q: "你做过什么？", a: "用 Python 做数据分析和报表，写过 SQL" }],
  });
  check("AI 职业规划", aiCareer["ok"] === true && aiCareer["degraded"] === false
    && (aiCareer["selected"] as Dict)?.["name"] === "数据分析", JSON.stringify(aiCareer).slice(0, 300));

  const aiDrill = await post(base, "/api/hall/interview/drill", {
    question: "介绍一下自己", answer: "我负责数据清洗，用 Python 处理 3 万条记录，时间缩短一半。",
  });
  check("AI 点评", aiDrill["ok"] === true && aiDrill["degraded"] === false
    && aiDrill["score"] === 91 && aiDrill["better_answer"] === "参考回答",
  JSON.stringify(aiDrill).slice(0, 300));

  const aiStart = await post(base, "/api/hall/interview/start", {
    config: { role: "数据分析", type: "hr", count: 3, lang: "zh" },
  });
  const aiSid = String(aiStart["session_id"] ?? "");
  check("AI 开始面试", aiStart["ok"] === true && aiStart["degraded"] === false
    && aiStart["total"] === 3 && aiStart["question"] === "AI 问题一"
    && aiStart["tip"] === "提示一", JSON.stringify(aiStart).slice(0, 300));

  const aiTurn1 = await post(base, "/api/hall/interview/turn", {
    session_id: aiSid,
    answer: "第一题：我负责数据清洗，用 Python 处理 3 万条记录，把整理时间从 2 小时降到 20 分钟。",
    duration_ms: 20000,
  });
  check("AI 追问优先", aiTurn1["ok"] === true && aiTurn1["degraded"] === false
    && aiTurn1["score"] === 88 && aiTurn1["question"] === "请补充一个具体数字。"
    && aiTurn1["index"] === 0, JSON.stringify(aiTurn1));

  const aiTurn2 = await post(base, "/api/hall/interview/turn", {
    session_id: aiSid, answer: "追问回答：数字是 3 万条记录。",
  });
  check("AI 追问后回主问题", aiTurn2["ok"] === true
    && aiTurn2["question"] === "AI 问题二" && aiTurn2["index"] === 1, JSON.stringify(aiTurn2));

  const aiReport = await post(base, "/api/hall/interview/report", { session_id: aiSid });
  const aiExpr = (aiReport["expression"] as Dict) ?? {};
  check("AI 复盘", aiReport["ok"] === true
    && (aiReport["report"] as Dict)?.["degraded"] === false
    && (aiReport["report"] as Dict)?.["overall"] === 86
    && Number(aiExpr["seconds"]) > 0, JSON.stringify(aiReport).slice(0, 300));

  // 模型返回非 JSON：两次解析都失败也要降级成功
  mode = "garbage";
  const fallback = await post(base, "/api/hall/interview/resume/analyze", {
    text: LONG_RESUME + "\n（用于触发降级的独立内容）",
  });
  check("模型乱码时降级", fallback["ok"] === true && fallback["degraded"] === true
    && (fallback["dimensions"] as Dict[]).length === 5, JSON.stringify(fallback).slice(0, 300));

  if (failures.length) {
    console.log("FAIL hall-interview-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   hall-interview-api");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
  try {
    stub.stop(true);
  } catch {
    /* ignore */
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
