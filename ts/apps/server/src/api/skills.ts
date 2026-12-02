/**
 * Skill 管理接口：对齐 app/api/skills.py。
 *
 * 设置面板通过这几个操作读写 data/skills/**：list / save / delete / toggle /
 * lint / trigger / 参考文件读写 / 导入导出。启停写 config，不动 SKILL.md。
 */
import { existsSync, mkdirSync } from "node:fs";
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  allSkills,
  deleteReference,
  deleteSkill,
  exportSkillZip,
  getSkill,
  importSkillFolder,
  importSkillZip,
  lintSkill,
  lintText,
  readReference,
  safeId,
  saveReference,
  saveSkill,
  setSkillEnabled,
  skillEnabled,
  skillsDir,
  stats as skillStats,
  triggerHint,
  triggerMatches,
  uniqueId,
} from "../domain/skills.ts";

type Dict = Record<string, unknown>;

function bad(h: { req: Request }, msg: string, code = 400) {
  return jsonResponse({ ok: false, error: msg }, code, h.req);
}

function stripErr(msg: string): string {
  return msg.replace(/^[❌ ]+/, "");
}

/** 使用统计里只取 usage 形状的条目（对齐 Python 的 _uses）。 */
function uses(): Dict {
  const stats = skillStats();
  const out: Dict = {};
  for (const [k, v] of Object.entries(stats)) {
    if (v && typeof v === "object" && !Array.isArray(v)) out[k] = v;
  }
  return out;
}

function items(): Dict[] {
  const used = uses();
  return allSkills(true).map((it) => {
    const row = (used[it.id] as Dict) ?? {};
    return {
      id: it.id,
      name: it.name,
      description: it.description,
      keywords: it.keywords,
      enabled: skillEnabled(it.id),
      text: it.text,
      path: it.path,
      files: it.files,
      uses: Math.trunc(Number(row["count"] ?? 0) || 0),
      last_used: row["last"] ?? 0,
    };
  });
}

function itemOf(sid: unknown): Dict | null {
  const it = getSkill(sid);
  if (!it) return null;
  return { id: it.id, name: it.name, path: it.path, files: it.files };
}

function filesOf(sid: unknown): unknown {
  const it = getSkill(sid);
  return it ? it.files : [];
}

route("/api/skills")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "list").trim();

  if (op === "list") {
    return jsonResponse({ ok: true, items: items(), dir: skillsDir() }, 200, h.req);
  }

  if (op === "save") {
    let sid = String(body["id"] ?? "").trim();
    // unique=true：新建。id 已被占用时自动换成 <id>-2、<id>-3……
    if (body["unique"]) sid = uniqueId(sid);
    const err = saveSkill(sid, body["text"] ?? "");
    if (err) return bad(h, stripErr(err));
    return jsonResponse(
      { ok: true, id: sid, item: itemOf(sid), items: items() },
      200,
      h.req,
    );
  }

  if (op === "delete") {
    const err = deleteSkill(body["id"] ?? "");
    if (err) return bad(h, stripErr(err));
    return jsonResponse({ ok: true, items: items() }, 200, h.req);
  }

  if (op === "toggle") {
    const err = setSkillEnabled(body["id"] ?? "", Boolean(body["enabled"]));
    if (err) return bad(h, stripErr(err));
    return jsonResponse({ ok: true, items: items() }, 200, h.req);
  }

  if (op === "lint") {
    const text = body["text"];
    if (text === null || text === undefined || text === "") {
      return jsonResponse({ ok: true, items: lintSkill(body["id"] ?? "") }, 200, h.req);
    }
    return jsonResponse(
      { ok: true, items: lintText(text, String(body["id"] ?? "")) },
      200,
      h.req,
    );
  }

  if (op === "trigger") {
    const text = String(body["text"] ?? "");
    const hits = triggerMatches(text, 5);
    return jsonResponse(
      {
        ok: true,
        hint: triggerHint(text),
        matches: hits.map(([id, name, score]) => ({ id, name, score })),
      },
      200,
      h.req,
    );
  }

  if (op === "read_file") {
    const text = readReference(body["id"] ?? "", body["file"] ?? "");
    if (!text) return bad(h, "没有这个参考文件");
    return jsonResponse({ ok: true, text }, 200, h.req);
  }

  if (op === "save_file") {
    const err = saveReference(body["id"] ?? "", body["file"] ?? "", body["text"] ?? "");
    if (err) return bad(h, stripErr(err));
    return jsonResponse({ ok: true, files: filesOf(body["id"] ?? "") }, 200, h.req);
  }

  if (op === "delete_file") {
    const err = deleteReference(body["id"] ?? "", body["file"] ?? "");
    if (err) return bad(h, stripErr(err));
    return jsonResponse({ ok: true, files: filesOf(body["id"] ?? "") }, 200, h.req);
  }

  if (op === "export") {
    const sid = String(body["id"] ?? "").trim();
    let data: Uint8Array;
    try {
      data = exportSkillZip(sid);
    } catch (err) {
      return bad(h, (err as Error).message);
    }
    return jsonResponse(
      {
        ok: true,
        filename: (safeId(sid) || "skill") + ".zip",
        data: Buffer.from(data).toString("base64"),
      },
      200,
      h.req,
    );
  }

  if (op === "import") {
    const raw = String(body["data"] ?? "");
    let data: Uint8Array;
    try {
      data = new Uint8Array(Buffer.from(raw, "base64"));
    } catch {
      return bad(h, "文件内容不是合法的 base64");
    }
    const [sid, err] = importSkillZip(data, String(body["filename"] ?? ""));
    if (err) return bad(h, stripErr(err));
    return jsonResponse({ ok: true, id: sid, items: items() }, 200, h.req);
  }

  if (op === "import_path") {
    const [sid, err] = importSkillFolder(body["path"] ?? "");
    if (err) return bad(h, stripErr(err));
    return jsonResponse({ ok: true, id: sid, items: items() }, 200, h.req);
  }

  if (op === "open") {
    // 只打开固定的 skills 目录，不接任意路径
    if (process.platform !== "win32") {
      return bad(h, "当前系统不支持打开文件夹", 500);
    }
    const folder = skillsDir();
    try {
      if (!existsSync(folder)) mkdirSync(folder, { recursive: true });
      Bun.spawn({ cmd: ["explorer.exe", folder], stdout: "ignore", stderr: "ignore" });
    } catch (err) {
      return bad(h, `打开文件夹失败：${(err as Error).message}`, 500);
    }
    return jsonResponse({ ok: true, path: folder }, 200, h.req);
  }

  return bad(h, `未知操作：${op}`);
});
