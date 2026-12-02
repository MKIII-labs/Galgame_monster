/**
 * 流式文本控制块摘除：只认 Agent 的 ```tool 围栏与 DeepSeek 原生工具标记。
 *
 * 记忆写入已改为原生 `memory_apply` 工具调用，不再有 ```memory / <memory>
 * 文本协议，也不再把块内容当成 ops 解析。
 */

export const DSML_OPEN = "<\uff5c\uff5cDSML\uff5c\uff5c calls>";
export const DSML_CLOSE = "</\uff5c\uff5cDSML\uff5c\uff5c>";
export const TOOL_FENCE = "```tool";

export type Opener = [string, string] | [string, string, boolean];

function fenceAtLineStart(buf: string, i: number, prevChar: string): boolean {
  const seg = buf.slice(0, i);
  const nl = seg.lastIndexOf("\n");
  if (nl >= 0) return !seg.slice(nl + 1).trim();
  return !seg.trim() && prevChar === "\n";
}

/** 从流式文本里摘出控制块（块内容不对外展示）。 */
export class TextBlockExtractor {
  openers: Opener[];
  visible: string[] = [];
  blockText = "";
  closed = false;
  private prevChar = "\n";
  private buf = "";
  private block: string[] = [];
  private inBlock = false;
  private closer = "```";

  constructor(openers: Opener[]) {
    this.openers = openers;
  }

  feed(chunk: unknown): string {
    this.buf += String(chunk ?? "");
    const out: string[] = [];
    const emit = (s: string): void => {
      if (!s) return;
      out.push(s);
      this.prevChar = s[s.length - 1];
    };

    for (;;) {
      if (this.inBlock) {
        const idx = this.buf.indexOf(this.closer);
        if (idx < 0) {
          const keep = this.closer.length - 1;
          if (this.buf.length > keep) {
            this.block.push(this.buf.slice(0, -keep));
            this.buf = this.buf.slice(-keep);
          }
          break;
        }
        this.block.push(this.buf.slice(0, idx));
        this.buf = this.buf.slice(idx + this.closer.length);
        this.inBlock = false;
        this.closed = true;
        continue;
      }

      let hit: { i: number; op: string; cl: string; skip: boolean } | null = null;
      const low = this.buf.toLowerCase();
      for (const spec of this.openers) {
        const op = spec[0];
        const cl = spec[1];
        const skip = spec.length > 2 ? Boolean(spec[2]) : true;
        const lineOnly = op.startsWith("```");
        const opLow = op.toLowerCase();
        let i = low.indexOf(opLow);
        while (i >= 0 && lineOnly && !fenceAtLineStart(this.buf, i, this.prevChar)) {
          i = low.indexOf(opLow, i + 1);
        }
        if (i >= 0 && (hit === null || i < hit.i)) hit = { i, op, cl, skip };
      }

      if (hit) {
        const after = this.buf.slice(hit.i + hit.op.length);
        if (hit.skip) {
          const nl = after.indexOf("\n");
          if (nl < 0) {
            if (hit.i > 0) emit(this.buf.slice(0, hit.i));
            this.buf = this.buf.slice(hit.i);
            break;
          }
          emit(this.buf.slice(0, hit.i));
          this.buf = after.slice(nl + 1);
        } else {
          emit(this.buf.slice(0, hit.i));
          this.buf = after;
        }
        this.inBlock = true;
        this.closer = hit.cl;
        continue;
      }

      let keep = 0;
      for (const spec of this.openers) {
        const op = spec[0];
        const max = Math.min(op.length, this.buf.length);
        for (let k = 1; k <= max; k++) {
          if (this.buf.slice(-k).toLowerCase() === op.slice(0, k).toLowerCase()) {
            keep = Math.max(keep, k);
          }
        }
      }
      if (keep) {
        emit(this.buf.slice(0, -keep));
        this.buf = this.buf.slice(-keep);
      } else {
        emit(this.buf);
        this.buf = "";
      }
      break;
    }

    const text = out.join("");
    if (text) this.visible.push(text);
    return text;
  }

  finish(): string {
    if (this.inBlock) {
      this.block.push(this.buf);
    } else if (this.buf) {
      this.visible.push(this.buf);
    }
    this.buf = "";
    this.blockText = this.block.join("").trim();
    return this.inBlock ? this.blockText : "";
  }

  visibleText(): string {
    return this.visible.join("");
  }
}

/** Agent 版：认 ```tool 围栏，也认 DeepSeek 原生工具调用标记。 */
export function ToolExtractor(): TextBlockExtractor {
  return new TextBlockExtractor([
    [TOOL_FENCE, "```"],
    [DSML_OPEN, DSML_CLOSE],
  ]);
}
