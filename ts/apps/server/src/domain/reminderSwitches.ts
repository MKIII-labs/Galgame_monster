/**
 * 提醒开关的公共判定：调度器与日历都要用，抽出来避免循环依赖。
 *
 * 缺失 / true 都算开；false / "0" / "off" 等算关（与 3.5.2 的 switch_on 一致）。
 */
import { loadConfig } from "./config.ts";

type Dict = Record<string, unknown>;

/** 提醒开关：缺失 / true 都算开。 */
export function switchOn(key: string, def = true, cfg: Dict = loadConfig()): boolean {
  try {
    const v = cfg[key] === undefined ? def : cfg[key];
    if (typeof v === "string") {
      return !["false", "0", "no", "off"].includes(v.trim().toLowerCase());
    }
    return Boolean(v);
  } catch {
    return def;
  }
}

/** 「程序关着也能弹」是否可用：总开关与系统通知都开着。 */
export function systemRemindersOn(cfg: Dict = loadConfig()): boolean {
  return switchOn("reminders_enabled", true, cfg)
    && switchOn("reminder_system_enabled", true, cfg);
}
