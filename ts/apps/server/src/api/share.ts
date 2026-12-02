/** 分享接口：对齐 app/api/share.py（预览 / 导出 / 列表 / 删除 / 导入 / 内联外链图）。 */
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { SECURITY_HEADERS, jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { publicGet } from "../domain/agent/net.ts";
import {
  askSavePath,
  defaultName,
  deleteExport,
  ensureExportDir,
  exportPath,
  exportShare,
  importPackage,
  listExports,
  preview,
  save,
} from "../domain/share/index.ts";

type Dict = Record<string, unknown>;

const MAX_IMPORT_B64 = 30 * 1024 * 1024;
const MAX_SHARE_IMAGE = 3 * 1024 * 1024;

route("/api/share/image")(async (h) => {
  const url = (h.url.searchParams.get("url") ?? "").trim();
  if (!url) return jsonResponse({ ok: false, error: "缺少图片地址" }, 400, h.req);
  const got = await publicGet(url, { timeout: 15, headers: { Accept: "image/*" } });
  if (!got) return jsonResponse({ ok: false, error: "图片抓取失败" }, 502, h.req);
  try {
    const res = got.res;
    if (res.status !== 200) {
      return jsonResponse({ ok: false, error: `图片返回 ${res.status}` }, 502, h.req);
    }
    const ctype = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!ctype.startsWith("image/")) {
      return jsonResponse({ ok: false, error: "目标不是图片" }, 400, h.req);
    }
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.length > MAX_SHARE_IMAGE) {
      return jsonResponse({ ok: false, error: "图片超过 3MB" }, 400, h.req);
    }
    if (!data.length) return jsonResponse({ ok: false, error: "图片为空" }, 400, h.req);
    return new Response(data, {
      status: 200,
      headers: {
        "Content-Type": ctype,
        "Cache-Control": "private, max-age=3600",
        ...SECURITY_HEADERS,
      },
    });
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `图片读取失败：${(err as Error).message}` },
      502,
      h.req,
    );
  }
});

route("/api/share/save")(async (h) => {
  const body = await h.body();
  const item = save(body["html"], String(body["title"] ?? ""));
  if (!item) return jsonResponse({ ok: false, error: "分享内容为空或过大" }, 400, h.req);
  return jsonResponse(
    { ok: true, id: item["id"], url: `/share/${String(item["id"])}.html` },
    200,
    h.req,
  );
});

route("/api/share/preview")(async (h) => {
  const body = await h.body();
  let out: Dict;
  try {
    out = preview(body);
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `预览生成失败：${(err as Error).message}` },
      400,
      h.req,
    );
  }
  out["ok"] = true;
  return jsonResponse(out, 200, h.req);
});

route("/api/share/export")(async (h) => {
  const body = await h.body();
  const fmt = String(body["format"] ?? "html").toLowerCase();
  if (fmt !== "html" && fmt !== "png" && fmt !== "package") {
    return jsonResponse({ ok: false, error: "不支持的格式" }, 400, h.req);
  }
  let savePath = "";
  if (body["save_as"]) {
    const picked = askSavePath(defaultName(fmt), fmt);
    if (picked === null) savePath = ""; // 没有可用对话框：退回默认导出目录
    else if (!picked) {
      return jsonResponse({ ok: false, canceled: true, error: "已取消保存" }, 200, h.req);
    } else savePath = picked;
  }
  try {
    return jsonResponse(exportShare(body, fmt, savePath), 200, h.req);
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `导出失败：${(err as Error).message}` },
      500,
      h.req,
    );
  }
});

route("/api/share/list")(async (h) => {
  return jsonResponse({ ok: true, items: listExports(), dir: ensureExportDir() }, 200, h.req);
});

route("/api/share/reveal")(async (h) => {
  const body = await h.body();
  const raw = String(body["path"] ?? "").trim();
  let path: string;
  if (raw) {
    path = raw;
    const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
    let isFile = false;
    try {
      isFile = statSync(path).isFile();
    } catch {
      isFile = false;
    }
    if (![".html", ".png", ".gmshare"].includes(ext) || !isFile) {
      return jsonResponse({ ok: false, error: "文件不存在或类型不支持" }, 400, h.req);
    }
  } else {
    path = exportPath(body["name"]);
    if (!path) {
      return jsonResponse({ ok: false, error: "文件不存在或名称非法" }, 404, h.req);
    }
  }
  if (process.platform !== "win32") {
    return jsonResponse(
      { ok: false, error: "仅 Windows 支持在资源管理器中定位" },
      501,
      h.req,
    );
  }
  try {
    Bun.spawn({
      cmd: ["explorer.exe", `/select,${path}`],
      stdout: "ignore",
      stderr: "ignore",
    });
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `打开资源管理器失败：${(err as Error).message}` },
      500,
      h.req,
    );
  }
  return jsonResponse({ ok: true, path, dir: dirname(path) }, 200, h.req);
});

route("/api/share/delete")(async (h) => {
  const body = await h.body();
  const ok = deleteExport(body["name"]);
  return jsonResponse({ ok, error: ok ? "" : "文件不存在或名称非法" }, 200, h.req);
});

route("/api/share/import")(async (h) => {
  const body = await h.body();
  const raw = String(body["data"] ?? "");
  if (!raw) return jsonResponse({ ok: false, error: "没有收到文件" }, 400, h.req);
  if (raw.length > MAX_IMPORT_B64) {
    return jsonResponse({ ok: false, error: "文件过大" }, 413, h.req);
  }
  const compact = raw.replace(/\s+/g, "");
  if (compact.length % 4 === 1) {
    return jsonResponse({ ok: false, error: "文件内容损坏" }, 400, h.req);
  }
  let data: Uint8Array;
  try {
    data = new Uint8Array(Buffer.from(compact, "base64"));
  } catch {
    return jsonResponse({ ok: false, error: "文件内容损坏" }, 400, h.req);
  }
  try {
    return jsonResponse(importPackage(data), 200, h.req);
  } catch (err) {
    return jsonResponse({ ok: false, error: (err as Error).message }, 400, h.req);
  }
});
