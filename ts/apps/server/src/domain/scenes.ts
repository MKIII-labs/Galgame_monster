/**
 * 场景包：办公 / 学习 / 生活（对齐 app/scenes.py）。
 *
 * 场景只影响系统提示里的一段「场景纪律」和能力清单的展示优先级，
 * 是会话级设置（session.scene），默认 general。
 */
import { scenePrompt } from "./chat/assembly.ts";

export interface SceneInfo {
  name: string;
  desc: string;
  prompt: string;
  caps: string[];
}

export const SCENES: Record<string, SceneInfo> = {
  general: { name: "通用", desc: "不做额外约束", prompt: "", caps: [] },
  office: {
    name: "办公",
    desc: "结论先行、清单化、主动建日程/任务",
    prompt: "",
    caps: ["calendar.create", "calendar.list", "calendar.update",
      "task.create", "task.list", "task.get", "memory.search",
      "note.search", "note.read", "search.web", "doc.read"],
  },
  study: {
    name: "学习",
    desc: "讲原理、分步骤、用提问确认理解",
    prompt: "",
    caps: ["task.create", "task.list", "memory.remember", "memory.search",
      "note.search", "note.read", "search.web", "doc.read"],
  },
  life: {
    name: "生活",
    desc: "轻松简短，关注时间、地点与提醒",
    prompt: "",
    caps: ["calendar.create", "calendar.list", "calendar.update",
      "memory.search", "memory.remember"],
  },
};

export function listScenes(): Array<{ id: string; name: string; desc: string }> {
  return Object.entries(SCENES).map(([id, v]) => ({ id, name: v.name, desc: v.desc }));
}

export function normalizeScene(scene: unknown): string {
  const s = String(scene ?? "").trim().toLowerCase();
  return s in SCENES ? s : "general";
}

/** 场景提示词统一由 chat/assembly 提供，避免两处文案漂移。 */
export function scenePromptOf(scene: unknown): string {
  return scenePrompt(normalizeScene(scene));
}
