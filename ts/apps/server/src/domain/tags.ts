/**
 * 标签规范化：任务 / 模板 / 知识库节点 / 批注共用。
 *
 * 统一规则：
 *   1. 数组或逗号（含中文逗号）分隔字符串都接受；
 *   2. 每项 trim，空项丢弃；
 *   3. 去重（大小写敏感，保留首次出现顺序）；
 *   4. 单项最长 40 字符，最多 20 项。
 *
 * 存储格式仍是逗号分隔字符串（任务 / 模板）或字符串数组（知识库 / 批注）。
 */
export const MAX_TAGS = 20;
export const MAX_TAG_LEN = 40;

export function tagList(input: unknown, maxTags = MAX_TAGS, maxLen = MAX_TAG_LEN): string[] {
  let raw: string[];
  if (Array.isArray(input)) {
    raw = input.map((x) => String(x ?? ""));
  } else {
    raw = String(input ?? "").replace(/，/g, ",").split(",");
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const tag = item.trim().slice(0, maxLen);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= maxTags) break;
  }
  return out;
}

/** 任务 / 模板的存储格式：逗号分隔。 */
export function normalizeTags(input: unknown, maxTags = MAX_TAGS, maxLen = MAX_TAG_LEN): string {
  return tagList(input, maxTags, maxLen).join(",");
}

/** LIKE 模式转义（配合 SQL 的 ESCAPE '\'）。 */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (m) => "\\" + m);
}

/** 精确标签匹配的 LIKE 参数：',a,b,' LIKE '%,tag,%'。 */
export function exactTagPattern(input: unknown): string {
  const tag = String(input ?? "").trim();
  return tag ? "%," + escapeLike(tag) + ",%" : "";
}
