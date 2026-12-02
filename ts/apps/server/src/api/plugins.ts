/**
 * 插件页 API：Python 工具插件 + MCP 摘要 + 内置发现源。
 * 对齐 app/api/plugins.py。
 */
import { mkdirSync } from "node:fs";
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  catalog, detail, installBuiltin, installDir, installFile, installGit, installUrl,
  installZip, listInstalled, mcpSetEnabled, mcpSetMaster, mcpSummary, PLUGIN_DIR,
  setEnabled, setMaster, uninstall,
} from "../domain/pluginManager.ts";

type Dict = Record<string, unknown>;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function bad(msg: string, code = 400): Response {
  return jsonResponse({ ok: false, error: msg }, code);
}

function payload(): Dict {
  return {
    plugins: listInstalled(),
    catalog: catalog(),
    mcp: mcpSummary(),
  };
}

route("/api/plugins")(async (h) => {
  const body = await h.body();
  const op = str(body["op"] || "list").trim();

  if (op === "list") return jsonResponse({ ok: true, ...payload() }, 200, h.req);

  if (op === "detail") {
    const item = detail(body["id"]);
    if (!item) return bad("没有这个插件");
    return jsonResponse({ ok: true, item }, 200, h.req);
  }

  if (op === "master") {
    setMaster(Boolean(body["enabled"]));
    return jsonResponse({
      ok: true, ...payload(), note: "工具插件总开关已更新，重启应用后生效",
    }, 200, h.req);
  }

  if (op === "toggle") {
    const err = setEnabled(body["id"], Boolean(body["enabled"]));
    if (err) return bad(err);
    return jsonResponse({
      ok: true, ...payload(), note: "启停已保存，重启应用后生效",
    }, 200, h.req);
  }

  if (op === "install") {
    const source = str(body["source"]).trim().toLowerCase();
    let pid: string | null = null;
    let err = "";
    if (source === "builtin") {
      [pid, err] = installBuiltin(body["id"]);
    } else if (source === "path") {
      const path = str(body["path"]).trim();
      if (path.toLowerCase().endsWith(".zip")) [pid, err] = installZip(path);
      else if (path.toLowerCase().endsWith(".py")) [pid, err] = installFile(path);
      else [pid, err] = installDir(path);
    } else if (source === "zip") {
      [pid, err] = installZip(body["path"]);
    } else if (source === "url") {
      [pid, err] = await installUrl(body["url"], str(body["sha256"]), Number(body["size"]) || 0);
    } else if (source === "git") {
      [pid, err] = await installGit(body["url"]);
    } else {
      return bad(`未知安装方式：${source}`);
    }
    if (err) return bad(err);
    return jsonResponse({
      ok: true, id: pid, ...payload(), note: `已安装 ${pid}，重启应用后加载`,
    }, 200, h.req);
  }

  if (op === "uninstall") {
    const err = uninstall(body["id"]);
    if (err) return bad(err);
    return jsonResponse({
      ok: true, ...payload(), note: "已卸载，重启应用后生效",
    }, 200, h.req);
  }

  if (op === "open_dir") {
    if (process.platform !== "win32") return bad("当前系统不支持打开文件夹", 500);
    try {
      mkdirSync(PLUGIN_DIR, { recursive: true });
      Bun.spawn({ cmd: ["explorer.exe", PLUGIN_DIR], stdout: "ignore", stderr: "ignore" });
    } catch (e) {
      return bad(`打开文件夹失败：${(e as Error).message}`, 500);
    }
    return jsonResponse({ ok: true, path: PLUGIN_DIR }, 200, h.req);
  }

  if (op === "mcp_master") {
    mcpSetMaster(Boolean(body["enabled"]));
    return jsonResponse({ ok: true, ...payload() }, 200, h.req);
  }

  if (op === "mcp_toggle") {
    const err = mcpSetEnabled(str(body["name"]), Boolean(body["enabled"]));
    if (err) return bad(err);
    return jsonResponse({ ok: true, ...payload() }, 200, h.req);
  }

  return bad(`未知操作：${op}`);
});
