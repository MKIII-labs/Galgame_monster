/**
 * Computer Use · 截图落盘。
 *
 * 把截图保存到会话沙箱的 `.gm/screenshots/`，返回相对路径；前端通过
 * `/api/sandbox/raw` 带鉴权读取，再显示在工具结果卡里。
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compactStamp } from "@gm/shared/util";
/** 每个沙箱只保留最近 100 张，避免长会话把目录撑大。 */
const KEEP = 100;
function mtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}
/** 保存 base64 PNG；成功返回沙箱相对路径，失败返回空串。 */
export function savePng(b64: unknown, sandbox: unknown, prefix = "shot"): string {
  const data = String(b64 ?? "");
  const root = String(sandbox ?? "");
  if (!data || !root) return "";
  try {
    const dir = join(resolve(root), ".gm", "screenshots");
    mkdirSync(dir, { recursive: true });
    const name = `${prefix}_${compactStamp(new Date(), "_")}_${randomBytes(3).toString("hex")}.png`;
    writeFileSync(join(dir, name), Buffer.from(data, "base64"));
    const files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".png"))
      .map((f) => ({ path: join(dir, f), m: mtime(join(dir, f)) })).sort((a, b) => b.m - a.m);
    for (const old of files.slice(KEEP)) {
      try {
        unlinkSync(old.path);
      } catch {
        /* 文件可能已被清理 */
      }
    }
    return `.gm/screenshots/${name}`;
  } catch {
    return "";
  }
}
