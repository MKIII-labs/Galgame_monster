/**
 * 沉浸式阅读 API：打开 PDF / Word / PPT / 原始字节 / 全文查找 / 选中翻译 / 术语表 /
 * 批注 / 翻译任务与事件流 / 导出 / 裁图 / 公式识别。
 *
 * 对齐 app/api/reader.py；Word / PPT 走 docparse 的段落流，版式导出为近似实现。
 */
import { basename, extname } from "node:path";
import { jsonResponse, SECURITY_HEADERS, textResponse } from "../http.ts";
import { route } from "../router.ts";
import { cleanSandbox } from "../domain/agent.ts";
import { deleteAnnotation, getDocument, listAnnotations, saveAnnotation, saveDocument } from "../domain/anno.ts";
import { getApiConf } from "../domain/config.ts";
import { quickChat } from "../domain/llm/quick.ts";
import { findSession, loadSessions } from "../domain/sessions.ts";
import {
  cropPng, formulaAiAvailable, loadGlossary, loadUserGlossary, mergedGlossary, parseDocument,
  readPdfBytes, recognizeFormula, ReaderError, resolveDoc, saveGlossary, saveUserGlossary,
  searchBlocks,
} from "../domain/reader.ts";
import {
  cancelJob, ensureGlossary, jobSnapshot, loadTranslations, startTranslate,
} from "../domain/reader_translate.ts";
import { exportDoc, exportName, ExportError, readExport, saveExport } from "../domain/reader_export.ts";

type Dict = Record<string, unknown>;

const LANG_NAMES: Record<string, string> = {
  zh: "简体中文", "zh-TW": "繁體中文", en: "English", ja: "日本語",
};
const DOC_ID_RE = /^[0-9a-f]{16}$/;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function bad(h: { req: Request }, msg: string, code = 400) {
  return jsonResponse({ ok: false, error: msg }, code, h.req);
}

function sessionSandbox(body: Dict): { sandbox: string } | Response {
  const s = findSession(loadSessions(false), str(body["session_id"]));
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 404);
  return { sandbox: cleanSandbox((s as unknown as Dict)["sandbox"]) };
}

function parseTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const v = JSON.parse(String(raw ?? "[]")) as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

/** 阅读器批注 → 前端用的扁平结构。 */
function annoShape(row: Dict): Dict {
  let anchor: Dict = {};
  try {
    const v = JSON.parse(String(row["anchor"] ?? "{}")) as unknown;
    anchor = v && typeof v === "object" && !Array.isArray(v) ? v as Dict : {};
  } catch {
    anchor = {};
  }
  return {
    id: row["id"],
    block_id: row["block_id"] ?? anchor["block_id"] ?? "",
    page: Number(row["page"] ?? anchor["page"] ?? 0) || 0,
    side: row["side"] ?? anchor["side"] ?? "src",
    quote: row["quote"] ?? "",
    question: row["question"] ?? "",
    answer: row["answer"] ?? "",
    comment: row["comment"] ?? "",
    kind: row["kind"] ?? "note",
    color: row["color"] ?? "yellow",
    tags: parseTags(row["tags"]),
    created: row["created_at"],
    updated: row["updated_at"],
  };
}

route("/api/reader/open")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]);
  try {
    const abs = resolveDoc(g.sandbox, rel);
    const meta = await parseDocument(abs, Boolean(body["force"]), rel);
    const lang = str(body["lang"]) || "zh";
    // 文献信息只补空白字段：PDF 内嵌元数据 / 首页文本提取到的不覆盖用户手填内容
    let doc = getDocument(rel);
    const extracted = meta["doc_meta"] && typeof meta["doc_meta"] === "object"
      ? meta["doc_meta"] as Dict : null;
    if (extracted) {
      const patch: Dict = {};
      const cur: Dict = doc ?? {};
      for (const key of ["title", "authors", "year", "venue", "doi", "abstract"]) {
        const have = cur[key];
        const empty = have === undefined || have === null || have === ""
          || (Array.isArray(have) && !have.length) || (key === "year" && !Number(have));
        if (!empty) continue;
        const got = extracted[key];
        const gotEmpty = got === undefined || got === null || got === ""
          || (Array.isArray(got) && !got.length) || (key === "year" && !Number(got));
        if (!gotEmpty) patch[key] = got;
      }
      if (Object.keys(patch).length) doc = saveDocument(rel, patch);
    }
    return jsonResponse({
      ...meta,
      translations: loadTranslations(abs, lang, meta["blocks"] as Dict[]),
      formula_ai: formulaAiAvailable(),
      annotations: listAnnotations(rel).map(annoShape),
      document: doc,
      ok: true,
    }, 200, h.req);
  } catch (e) {
    if (e instanceof ReaderError) return bad(h, e.message);
    return bad(h, `解析失败：${(e as Error).message}`, 500);
  }
});

route("/api/reader/file")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  try {
    const data = readPdfBytes(g.sandbox, body["path"]);
    return new Response(data, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Cache-Control": "private, max-age=60",
        ...SECURITY_HEADERS,
      },
    });
  } catch (e) {
    if (e instanceof ReaderError) return bad(h, e.message);
    return bad(h, `读取失败：${(e as Error).message}`, 500);
  }
});

route("/api/reader/search")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]);
  const q = str(body["q"]).trim();
  try {
    const abs = resolveDoc(g.sandbox, rel);
    const meta = await parseDocument(abs, false, rel);
    if (!q) return jsonResponse({ ok: true, items: [], total: 0, truncated: false }, 200, h.req);
    const res = searchBlocks(meta, q);
    res["ok"] = true;
    return jsonResponse(res, 200, h.req);
  } catch (e) {
    if (e instanceof ReaderError) return bad(h, e.message);
    return bad(h, `解析失败：${(e as Error).message}`, 500);
  }
});

// ---------------------------------------------------------------- 选中片段翻译

route("/api/reader/selection")(async (h) => {
  const body = await h.body();
  const text = str(body["text"]).trim().slice(0, 1200);
  if (!text) return bad(h, "没有选中文字");
  const ctx = str(body["context"]).trim().slice(0, 600);
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  if (!apiKey) return bad(h, "模型调用失败：未配置聊天接口密钥", 500);
  const sys = "你是学术论文翻译引擎。只输出中文译文，不要解释、不要引号、不要重复原文。"
    + "术语与给出的上下文保持一致，公式和编号原样保留。";
  const user = `文档上下文：${ctx || "（无）"}\n\n选中片段：\n${text}`;
  const need = Math.min(1200, Math.max(200, text.length * 2));
  try {
    const ans = (await quickChat({
      apiKey, apiUrl, apiModel,
      messages: [
        { role: "system", content: sys },
        { role: "user", content: user },
      ],
      maxTokens: need, source: "reader",
    })).trim();
    if (!ans) return bad(h, "模型没有返回内容", 500);
    return jsonResponse({ ok: true, text: ans }, 200, h.req);
  } catch (e) {
    return bad(h, `模型调用失败：${(e as Error).message}`, 500);
  }
});

// ---------------------------------------------------------------- 术语表

route("/api/reader/glossary")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const lang = str(body["lang"]) || "zh";
  const action = str(body["action"]);
  try {
    const abs = resolveDoc(g.sandbox, body["path"]);
    const payload = (): Dict => {
      const merged = mergedGlossary(abs, lang);
      const doc = loadGlossary(abs, lang);
      return {
        ok: true,
        terms: merged.terms,
        title: String(doc["title"] ?? ""),
        domain: merged.domain,
        version: merged.version,
        changed_terms: merged.changed_terms,
      };
    };
    if (action === "regenerate") {
      const meta = await parseDocument(abs, false, str(body["path"]));
      await ensureGlossary(
        abs, meta["blocks"] as Dict[], lang, LANG_NAMES[lang] ?? "简体中文", true,
      );
      return jsonResponse(payload(), 200, h.req);
    }
    if (action === "save") {
      saveGlossary(abs, lang, body["terms"] ?? [], { domain: str(body["domain"]) });
      return jsonResponse(payload(), 200, h.req);
    }
    if (action === "feedback") {
      const src = str(body["src"]).trim().slice(0, 120);
      const dst = str(body["dst"]).trim().slice(0, 120);
      if (!src || !dst) return bad(h, "术语和译名都不能为空");
      const merged = mergedGlossary(abs, lang);
      const next = merged.terms.filter((t) => t.src.toLowerCase() !== src.toLowerCase());
      next.unshift({ src, dst, layer: "user", locked: true });
      saveGlossary(abs, lang, next);
      return jsonResponse(payload(), 200, h.req);
    }
    if (action === "lock") {
      const src = str(body["src"]).trim();
      if (!src) return bad(h, "缺少术语");
      const merged = mergedGlossary(abs, lang);
      const next = merged.terms.map((t) => (
        t.src.toLowerCase() === src.toLowerCase()
          ? { ...t, locked: Boolean(body["locked"]) } : t
      ));
      saveGlossary(abs, lang, next);
      return jsonResponse(payload(), 200, h.req);
    }
    if (action === "user_load") {
      return jsonResponse({ ok: true, terms: loadUserGlossary(lang) }, 200, h.req);
    }
    if (action === "user_save") {
      const terms = saveUserGlossary(lang, body["terms"] ?? []);
      return jsonResponse({ ok: true, terms }, 200, h.req);
    }
    return jsonResponse(payload(), 200, h.req);
  } catch (e) {
    if (e instanceof ReaderError) return bad(h, e.message);
    return bad(h, str((e as Error).message).slice(0, 200), 500);
  }
});

// ---------------------------------------------------------------- 参考文献 / 关系

route("/api/reader/references")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  try {
    const abs = resolveDoc(g.sandbox, body["path"]);
    const meta = await parseDocument(abs, false, str(body["path"]));
    return jsonResponse({
      ok: true,
      references: meta["references"] ?? { entries: [], cited: [] },
      relations: meta["relations"] ?? { figures: [], tables: [], equations: [], citations: [], links: [] },
      structure: meta["structure"] ?? { sections: [], groups: {} },
    }, 200, h.req);
  } catch (e) {
    if (e instanceof ReaderError) return bad(h, e.message);
    return bad(h, `解析失败：${(e as Error).message}`, 500);
  }
});

// ---------------------------------------------------------------- 批注

route("/api/reader/anno/save")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]);
  try {
    resolveDoc(g.sandbox, rel);
  } catch {
    return bad(h, "文件不存在");
  }
  const blockId = str(body["block_id"]).trim().slice(0, 80);
  const answer = str(body["answer"]).trim().slice(0, 12000);
  const comment = str(body["comment"]).trim().slice(0, 8000);
  const quote = str(body["quote"]).trim().slice(0, 4000);
  if (!blockId && !answer && !comment) return bad(h, "批注内容不能为空");
  let kind = str(body["kind"]);
  if (!["highlight", "note", "excerpt", "qa"].includes(kind)) {
    kind = answer ? "qa" : "highlight";
  }
  const page = Number(body["page"] ?? 0) || 0;
  const aid = saveAnnotation({
    id: body["id"],
    doc_key: rel,
    kind,
    color: body["color"] || "yellow",
    anchor: {
      block_id: blockId, page,
      side: body["side"] === "dst" ? "dst" : "src",
    },
    quote,
    comment,
    question: str(body["question"]).trim().slice(0, 1000),
    answer,
    tags: body["tags"],
  });
  if (!aid) return bad(h, "批注内容不能为空");
  return jsonResponse({
    ok: true, id: aid, items: listAnnotations(rel).map(annoShape),
  }, 200, h.req);
});

route("/api/reader/anno/delete")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]);
  try {
    resolveDoc(g.sandbox, rel);
  } catch {
    return bad(h, "文件不存在");
  }
  deleteAnnotation(body["id"]);
  return jsonResponse({ ok: true, items: listAnnotations(rel).map(annoShape) }, 200, h.req);
});

// ---------------------------------------------------------------- 裁图 / 公式

route("/api/reader/crop")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const page = Math.trunc(Number(body["page"]));
  const rect = Array.isArray(body["rect"]) ? body["rect"] : [];
  if (!Number.isFinite(page) || page <= 0 || rect.length !== 4) {
    return bad(h, "参数不对");
  }
  try {
    const abs = resolveDoc(g.sandbox, body["path"]);
    const png = await cropPng(abs, page, rect);
    return new Response(png, {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "private, max-age=86400",
        ...SECURITY_HEADERS,
      },
    });
  } catch (e) {
    if (e instanceof ReaderError) return bad(h, e.message);
    return bad(h, `裁图失败：${(e as Error).message}`, 500);
  }
});

route("/api/reader/formula")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const page = Math.trunc(Number(body["page"]));
  const rect = Array.isArray(body["rect"]) ? body["rect"] : [];
  if (!Number.isFinite(page) || page < 1 || rect.length !== 4) {
    return bad(h, "参数不合法");
  }
  try {
    const abs = resolveDoc(g.sandbox, body["path"]);
    const latex = await recognizeFormula(abs, page, rect);
    return jsonResponse({ ok: true, latex }, 200, h.req);
  } catch (e) {
    return bad(h, str((e as Error).message).slice(0, 200));
  }
});

// ---------------------------------------------------------------- 翻译任务

route("/api/reader/translate")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const lang = str(body["lang"]) || "zh";
  let abs: string;
  let meta: Dict;
  try {
    abs = resolveDoc(g.sandbox, body["path"]);
    meta = await parseDocument(abs, false, str(body["path"]));
  } catch (e) {
    if (e instanceof ReaderError) return bad(h, e.message);
    return bad(h, `解析失败：${(e as Error).message}`, 500);
  }
  let blocks = Array.isArray(meta["blocks"]) ? meta["blocks"] as Dict[] : [];
  const pages = body["pages"];
  if (Array.isArray(pages) && pages.length) {
    const want = new Set<number>();
    for (const p of pages) {
      const n = Math.trunc(Number(p));
      if (Number.isFinite(n)) want.add(n);
    }
    if (want.size) {
      blocks = blocks.filter((b) => want.has(Number(b["page"]))
        || (Array.isArray(b["parts"]) && (b["parts"] as Dict[]).some((pt) => want.has(Number(pt["page"])))));
    }
  }
  try {
    const res = await startTranslate(abs, blocks, lang, LANG_NAMES[lang] ?? "简体中文", {
      force: Boolean(body["force"]),
      forceStale: Boolean(body["force_stale"] || body["forceStale"]),
      allBlocks: Array.isArray(meta["blocks"]) ? meta["blocks"] as Dict[] : undefined,
    });
    return jsonResponse({ ok: true, job_id: res.jobId, total: res.total }, 200, h.req);
  } catch (e) {
    return bad(h, `启动翻译失败：${(e as Error).message}`, 500);
  }
});

route("/api/reader/events")(async (h) => {
  const body = await h.body();
  const job = jobSnapshot(str(body["job_id"]));
  if (!job) return bad(h, "任务不存在或已过期", 404);
  const sinceRaw = Number.parseInt(str(body["since"] || "0"), 10);
  const since = Number.isFinite(sinceRaw) ? sinceRaw : 0;
  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (obj: Dict): boolean => {
        if (cancelled) return false;
        try {
          controller.enqueue(encoder.encode("data: " + JSON.stringify(obj) + "\n\n"));
          return true;
        } catch {
          cancelled = true;
          return false;
        }
      };
      let sent = Math.max(0, since);
      let lastTick = Date.now();
      for (;;) {
        if (cancelled) return;
        const batch = job.events.filter((e) => Number(e["_seq"] ?? 0) > sent);
        for (const e of batch) {
          if (!write(e)) return;
          sent = Math.max(sent, Number(e["_seq"] ?? 0));
        }
        if (job.done && !batch.length) break;
        if (!batch.length) {
          if (Date.now() - lastTick >= 5000) {
            if (!write({ type: "tick" })) return;
            lastTick = Date.now();
          }
          await Bun.sleep(200);
        }
      }
      try {
        controller.close();
      } catch {
        /* ignore */
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
      Connection: "close",
    },
  });
});

route("/api/reader/cancel")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  return jsonResponse({ ok: cancelJob(str(body["job_id"])) }, 200, h.req);
});

// ---------------------------------------------------------------- 导出

route("/api/reader/export")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const mode = str(body["mode"]) || "mono";
  const lang = str(body["lang"]) || "zh";
  let abs: string;
  let meta: Dict;
  try {
    abs = resolveDoc(g.sandbox, body["path"]);
    meta = await parseDocument(abs, false, str(body["path"]));
  } catch (e) {
    if (e instanceof ReaderError) return bad(h, e.message);
    return bad(h, `解析失败：${(e as Error).message}`, 500);
  }
  try {
    const translations = loadTranslations(abs, lang, meta["blocks"] as Dict[]);
    const res = await exportDoc(meta, translations, mode, abs);
    const name = exportName(meta, mode, res.ext);
    const saved = saveExport(abs, res.raw, name);
    const url = `/api/reader/export/file?doc=${saved.docId}&name=${encodeURIComponent(saved.name)}`;
    return jsonResponse({
      ok: true, url, name: saved.name, bytes: res.raw.length,
      mime: res.mime, missing: res.missing, mode,
      warnings: res.warnings ?? [],
      warn: (res.warnings ?? []).join("；"),
    }, 200, h.req);
  } catch (e) {
    if (e instanceof ExportError) return bad(h, e.message);
    return bad(h, `导出失败：${(e as Error).message}`, 500);
  }
});

route("/api/reader/export/file", ["GET"])(async (h) => {
  const doc = h.url.searchParams.get("doc") ?? "";
  const name = h.url.searchParams.get("name") ?? "";
  if (!DOC_ID_RE.test(doc) || !name || basename(name) !== name) {
    return bad(h, "参数不合法");
  }
  const raw = readExport(doc, name);
  if (!raw) return bad(h, "文件不存在或已过期，请重新导出", 404);
  const ext = extname(name).toLowerCase();
  const ctype = ext === ".pdf" ? "application/pdf" : "text/markdown; charset=utf-8";
  return textResponse(raw, 200, ctype, {
    "Cache-Control": "private, max-age=60",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
});
