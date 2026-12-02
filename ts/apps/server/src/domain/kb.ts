/** 知识库读取：对齐 app/knowledge.py 的 load_kb_index / load_kb。 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { KB_DIR, KB_INDEX, readJson } from "@gm/shared";
import type { KbFile, KbListItem } from "@gm/shared";
import { tagList } from "./tags.ts";

type Dict = Record<string, unknown>;

export function defaultGraph(): Dict {
  return { repel: 9000, center: 0.3, link: 0.04, distance: 130 };
}

export function loadKbIndex(): { kbs: KbListItem[] } {
  const data = readJson<unknown>(KB_INDEX, null);
  if (!data || typeof data !== "object" || Array.isArray(data)) return { kbs: [] };
  const idx = data as Dict;
  if (!Array.isArray(idx["kbs"])) idx["kbs"] = [];
  return idx as unknown as { kbs: KbListItem[] };
}

export function kbPath(id: string): string {
  return resolve(KB_DIR, String(id) + ".json");
}

export function loadKb(id: unknown): KbFile | null {
  const key = String(id ?? "");
  if (!key) return null;
  const path = kbPath(key);
  if (!existsSync(path)) return null;
  const kb = readJson<unknown>(path, null);
  if (!kb || typeof kb !== "object" || Array.isArray(kb)) return null;
  const row = kb as Dict;
  if (!Array.isArray(row["nodes"])) row["nodes"] = [];
  if (!Array.isArray(row["edges"])) row["edges"] = [];
  if (!row["graph"] || typeof row["graph"] !== "object") row["graph"] = defaultGraph();
  if (typeof row["prompt"] !== "string") row["prompt"] = "";
  if (!Array.isArray(row["families"])) row["families"] = [];
  if (typeof row["layout_mode"] !== "string") row["layout_mode"] = "stable";
  if (!row["layout_version"]) row["layout_version"] = 1;
  for (const node of row["nodes"] as unknown[]) {
    if (node && typeof node === "object" && !Array.isArray(node)) {
      const n = node as Dict;
      if (!Array.isArray(n["notes"])) n["notes"] = [];
      if (!Array.isArray(n["aliases"])) n["aliases"] = [];
      // 兼容旧数据：tags 可能是字符串 / 含重复项
      n["tags"] = tagList(n["tags"]);
    }
  }
  return row as KbFile;
}
