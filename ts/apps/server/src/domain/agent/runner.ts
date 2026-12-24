/**
 * Turn Runner：显式 Step 状态机（P0-2 第一步）。
 *
 * 把「一轮对话」的生命周期显式化为阶段：
 *   prepare → model → decide → execute → checkpoint → model → … → finalize → 完成
 * 只负责阶段迁移、步骤审计与检查点回调，不直接摸 HTTP / SSE / 工具实现；
 * 聊天主循环通过 enter()/checkpoint()/finish() 接入，后续可被无头 CLI / 评测复用。
 */
type Dict = Record<string, unknown>;

export type TurnPhase = "prepare" | "model" | "decide" | "execute" | "checkpoint" | "finalize";
export type TurnStatus = "running" | "completed" | "stopped" | "error";
export type StepStatus = "running" | "ok";
export interface TurnStep {
  index: number;
  phase: TurnPhase;
  round: number;
  startedAt: number;
  endedAt: number | null;
  status: StepStatus;
  meta: Dict;
}
export interface TurnCheckpoint {
  turn: number;
  round: number;
  phase: TurnPhase;
  step: number;
  at: number;
  meta: Dict;
}
export interface TurnRunnerOptions {
  sid: string;
  turn: number;
  /** 记录检查点（例如写入 thread.jsonl 的 step/checkpoint）；失败不影响主流程。 */
  onCheckpoint?: (cp: TurnCheckpoint) => void;
  now?: () => number;
  /** strict=true 时非法阶段迁移抛错（测试/驱动器用）；生产默认记录到 violations 后继续。 */
  strict?: boolean;
}
const ALLOWED: Record<TurnPhase, readonly TurnPhase[]> = {
  prepare: ["model", "checkpoint", "finalize"],
  model: ["decide", "execute", "checkpoint", "finalize"],
  decide: ["model", "execute", "checkpoint", "finalize"],
  execute: ["model", "checkpoint", "finalize"],
  checkpoint: ["model", "finalize"],
  finalize: [],
};
function cleanMeta(meta: unknown): Dict {
  return meta && typeof meta === "object" && !Array.isArray(meta) ? { ...(meta as Dict) } : {};
}
export class TurnRunner {
  readonly sid: string;
  readonly turn: number;
  private readonly now: () => number;
  private readonly onCheckpoint?: (cp: TurnCheckpoint) => void;
  private readonly strict: boolean;
  private stepList: TurnStep[] = [];
  private currentStep: TurnStep;
  private phaseName: TurnPhase = "prepare";
  private statusName: TurnStatus = "running";
  private roundNo = 0;
  private checkpointCount = 0;
  private violations: string[] = [];
  private finishedAt: number | null = null;
  constructor(opts: TurnRunnerOptions) {
    this.sid = String(opts.sid ?? "");
    this.turn = Number.isFinite(Number(opts.turn)) ? Math.trunc(Number(opts.turn)) : 0;
    this.now = typeof opts.now === "function" ? opts.now : () => Math.round(Date.now()) / 1000;
    this.onCheckpoint = opts.onCheckpoint;
    this.strict = opts.strict === true;
    this.currentStep = this.open("prepare", 0, {});
  }
  private open(phase: TurnPhase, round: number, meta: Dict): TurnStep {
    const step: TurnStep = {
      index: this.stepList.length, phase, round: Math.max(0, Math.trunc(Number(round) || 0)),
      startedAt: this.now(), endedAt: null, status: "running", meta: cleanMeta(meta),
    };
    this.stepList.push(step);
    return step;
  }
  private close(status: StepStatus): void {
    if (this.currentStep.status === "running") {
      this.currentStep.status = status;
      this.currentStep.endedAt = this.now();
    }
  }
  private violation(msg: string): void {
    this.violations.push(msg);
    if (this.strict) throw new Error(msg);
  }
  get phase(): TurnPhase { return this.phaseName; }
  get status(): TurnStatus { return this.statusName; }
  get round(): number { return this.roundNo; }
  get steps(): TurnStep[] { return this.stepList; }
  get checkpoints(): number { return this.checkpointCount; }
  get phaseViolations(): string[] { return this.violations; }
  get finishedAtTime(): number | null { return this.finishedAt; }
  canEnter(next: TurnPhase): boolean {
    return next === this.phaseName || ALLOWED[this.phaseName].includes(next);
  }
  /**
   * 进入下一阶段，关闭当前步骤并开启新步骤。
   * round 可从第三个参数或 meta.round 传入；相同阶段会切出一个新步骤（便于跨轮审计）。
   */
  enter(next: TurnPhase, meta: Dict = {}, roundIn?: number): TurnStep {
    if (this.statusName !== "running") {
      this.violation(`cannot enter ${next} after finish (${this.statusName})`);
      return this.currentStep;
    }
    if (!this.canEnter(next)) {
      this.violation(`invalid transition ${this.phaseName} -> ${next}`);
      // 生产宽松模式也继续迁移，避免异常边界把聊天卡死；strict 模式已抛错
    }
    const metaObj = cleanMeta(meta);
    const round = Number.isFinite(Number(roundIn))
      ? Math.trunc(Number(roundIn))
      : (Number.isFinite(Number(metaObj["round"])) ? Math.trunc(Number(metaObj["round"])) : this.roundNo);
    this.close("ok");
    this.phaseName = next;
    if (round > 0) this.roundNo = round;
    this.currentStep = this.open(next, this.roundNo, metaObj);
    return this.currentStep;
  }
  /** 记录一个步骤级检查点：自动进入 checkpoint 阶段并回调持久化。 */
  checkpoint(meta: Dict = {}): TurnCheckpoint {
    const metaObj = cleanMeta(meta);
    if (this.statusName !== "running") {
      this.violation(`cannot checkpoint after finish (${this.statusName})`);
      return { turn: this.turn, round: this.roundNo, phase: this.phaseName, step: this.currentStep.index, at: this.now(), meta: metaObj };
    }
    const round = Number.isFinite(Number(metaObj["round"])) ? Math.trunc(Number(metaObj["round"])) : this.roundNo;
    this.enter("checkpoint", metaObj, round);
    this.checkpointCount += 1;
    const cp: TurnCheckpoint = {
      turn: this.turn, round: this.roundNo, phase: this.phaseName,
      step: this.currentStep.index, at: this.now(), meta: metaObj,
    };
    if (this.onCheckpoint) {
      try {
        this.onCheckpoint(cp);
      } catch {
        /* 检查点旁路失败不影响主流程 */
      }
    }
    return cp;
  }
  /** 结束本轮（任何阶段都可进入终态：正常完成 / 停止 / 出错）。 */
  finish(status: Exclude<TurnStatus, "running">, meta: Dict = {}): void {
    if (this.statusName !== "running") return;
    const metaObj = cleanMeta(meta);
    this.close("ok");
    this.statusName = status;
    this.finishedAt = this.now();
    Object.assign(this.currentStep.meta, metaObj);
  }
  snapshot(): Dict {
    return {
      sid: this.sid, turn: this.turn, phase: this.phaseName, status: this.statusName, round: this.roundNo,
      checkpoints: this.checkpointCount, violations: [...this.violations],
      finishedAt: this.finishedAt, steps: this.stepList.map((s) => ({ ...s, meta: { ...s.meta } })),
    };
  }
}
