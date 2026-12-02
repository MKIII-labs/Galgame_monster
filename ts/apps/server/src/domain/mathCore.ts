/**
 * 数学竞技场：共享常量、8 维能力层与确定性随机数。
 * 对齐 app/math/constants.py / app/math/abilities.py / app/math/errors.py。
 */
export type Dict = Record<string, unknown>;

/** 数学竞技场的公共异常；文案可直接展示给用户。 */
export class MathError extends Error {}

export const ROUND_TTL_SEC = 6 * 3600;
export const MAX_AI = 3;
export const QUESTION_COUNT = 5;

export const SUBJECT_NAMES: Record<string, string> = {
  analysis: "数学分析",
  algebra: "高等代数",
  number: "初等数论",
  abstract: "抽象代数",
  probability: "概率论",
  statistics: "数理统计",
  ode: "常微分方程",
  complex: "复变函数",
  geometry: "解析几何",
  numerical: "数值分析",
  modeling: "数学建模",
  discrete: "离散数学",
};

// 选课粒度：数学分析拆 3 学期、高等代数拆 2 学期；其余课程与学科一一对应。
export const COURSE_NAMES: Record<string, string> = {
  analysis1: "数学分析（一）",
  analysis2: "数学分析（二）",
  analysis3: "数学分析（三）",
  algebra1: "高等代数（一）",
  algebra2: "高等代数（二）",
  number: "初等数论",
  abstract: "抽象代数",
  probability: "概率论",
  statistics: "数理统计",
  ode: "常微分方程",
  complex: "复变函数",
  geometry: "解析几何",
  numerical: "数值分析",
  modeling: "数学建模",
  discrete: "离散数学",
};

export const COURSE_PARENT: Record<string, string> = {
  analysis1: "analysis",
  analysis2: "analysis",
  analysis3: "analysis",
  algebra1: "algebra",
  algebra2: "algebra",
  number: "number",
  abstract: "abstract",
  probability: "probability",
  statistics: "statistics",
  ode: "ode",
  complex: "complex",
  geometry: "geometry",
  numerical: "numerical",
  modeling: "modeling",
  discrete: "discrete",
};

export const COURSE_ORDER = [
  "analysis1", "analysis2", "analysis3", "algebra1", "algebra2",
  "number", "abstract", "discrete", "probability", "statistics",
  "ode", "complex", "geometry", "numerical", "modeling",
];

export const AI_PLAYERS: Dict[] = [
  {
    id: "ai_rigorous", name: "严谨派", style: "先证条件，再算结果",
    base: 0.74, tf_bonus: 0.08, calc_bonus: 0.05, speed: [8, 22],
  },
  {
    id: "ai_intuitive", name: "直觉派", style: "先估量级，快速作答",
    base: 0.52, tf_bonus: -0.05, calc_bonus: -0.03, speed: [2, 10],
  },
  {
    id: "ai_counter", name: "反例派", style: "先找反例，再下判断",
    base: 0.63, tf_bonus: 0.11, calc_bonus: -0.02, speed: [4, 14],
  },
];

export const HUMAN_ID = "you";

// ------------------------------------------------------------ 过程能力层

export const ABILITIES = [
  "framing", "assumption", "method", "condition",
  "evidence", "robustness", "argument", "reflection",
] as const;

export const ABILITY_NAMES: Record<string, string> = {
  framing: "定义问题",
  assumption: "建立假设",
  method: "选择方法",
  condition: "判断适用性",
  evidence: "证据",
  robustness: "稳健性",
  argument: "论证",
  reflection: "反思迁移",
};

/** 96 个知识点 → 主能力。按学科分组，便于以后人工校正。 */
export const SKILL_ABILITY: Record<string, string> = {
  // 数学分析
  "数列极限": "method",
  "连续与可导": "condition",
  "导数应用": "method",
  "黎曼积分": "method",
  "反常积分": "condition",
  "级数": "condition",
  "全微分": "condition",
  "多元连续与偏导": "condition",
  "混合偏导": "condition",
  "重积分": "method",
  "曲线积分": "method",
  "Green 公式": "condition",
  // 高等代数
  "行列式": "method",
  "矩阵运算": "method",
  "线性方程组": "method",
  "秩与特征值": "condition",
  "特征值": "method",
  "对角化": "condition",
  "二次型": "method",
  "线性变换": "argument",
  "多项式": "method",
  "Jordan 标准形": "condition",
  // 抽象代数
  "子群": "condition",
  "正规子群": "condition",
  "循环群": "method",
  "同态": "argument",
  "理想": "condition",
  "整环": "condition",
  "置换": "method",
  "群中心": "argument",
  // 解析几何
  "向量点积": "method",
  "向量叉积": "method",
  "向量垂直": "condition",
  "平面方程": "method",
  "点到平面距离": "method",
  "旋转变换": "method",
  "二次曲面": "condition",
  // 初等数论
  "整除": "method",
  "同余": "method",
  "最大公因数": "method",
  "欧拉函数": "method",
  "素数": "method",
  "费马小定理": "condition",
  "二次剩余": "condition",
  "因数分解": "method",
  "奇偶性": "argument",
  "无理数": "argument",
  // 概率论
  "条件概率": "method",
  "条件概率与独立性": "condition",
  "独立性": "assumption",
  "互斥与独立": "assumption",
  "期望与方差": "method",
  "随机变量类型": "condition",
  "相关与独立": "assumption",
  // 数理统计
  "假设检验": "evidence",
  "置信区间": "evidence",
  "无偏估计": "condition",
  "极大似然": "method",
  // 常微分方程
  "方程分类": "condition",
  "一阶方程": "method",
  "一阶线性方程": "method",
  "二阶常系数方程": "method",
  "初值问题": "condition",
  "线性方程": "method",
  "线性相关与无关": "argument",
  "Wronskian": "evidence",
  // 复变函数
  "复数的模": "method",
  "复数的辐角": "method",
  "解析函数": "condition",
  "解析性判定": "condition",
  "Cauchy–Riemann 方程": "condition",
  "初等解析函数": "method",
  "围道积分": "method",
  "奇点": "condition",
  // 数值分析
  "误差": "robustness",
  "二分法": "method",
  "Newton 法": "method",
  "求根方法": "method",
  "数值积分": "method",
  "条件数": "robustness",
  // 数学建模
  "建模流程": "framing",
  "数据分析": "evidence",
  "模型选择": "reflection",
  "线性规划": "method",
  "人口模型": "method",
  "指数模型": "method",
  "冷却模型": "method",
  "复利": "method",
  "排队模型": "method",
  "金融建模": "method",
  "Bayes 与假阳性": "evidence",
  // 离散数学
  "集合与关系": "method",
  "等价关系": "condition",
  "欧拉图": "condition",
  "树": "condition",
  "命题逻辑": "argument",
};

export function abilityOf(skill: unknown): string {
  const key = skill ? String(skill) : "";
  return SKILL_ABILITY[key] ?? "method";
}

function abilityRow(ability: string, name: string): Dict {
  return {
    ability, ability_name: name, attempts: 0,
    correct: 0, score: 0.0, time_ms: 0,
  };
}

/**
 * 把逐题记录聚合成 by_skill / by_ability。
 * rows: [{skill, correct, score?, elapsed_ms?}, ...]
 * accuracy 是百分比；score 是 0–100 的平均分，便于与竞技场现有展示一致。
 */
export function aggregate(rows: unknown): { by_skill: Dict[]; by_ability: Dict[] } {
  const bySkill = new Map<string, Dict>();
  const byAbility = new Map<string, Dict>();
  for (const raw of Array.isArray(rows) ? rows : []) {
    if (!isDict(raw)) continue;
    const item = raw;
    const skill = str(item["skill"]) || "未标注";
    const correct = Boolean(item["correct"]);
    const score = num(item["score"]) || 0;
    const elapsed = int(item["elapsed_ms"]) || 0;
    let s = bySkill.get(skill);
    if (!s) {
      s = { skill, attempts: 0, correct: 0, score: 0.0, time_ms: 0 };
      bySkill.set(skill, s);
    }
    s["attempts"] = num(s["attempts"]) + 1;
    s["correct"] = num(s["correct"]) + (correct ? 1 : 0);
    s["score"] = num(s["score"]) + score;
    s["time_ms"] = num(s["time_ms"]) + elapsed;

    const key = abilityOf(skill);
    let a = byAbility.get(key);
    if (!a) {
      a = abilityRow(key, ABILITY_NAMES[key] ?? key);
      byAbility.set(key, a);
    }
    a["attempts"] = num(a["attempts"]) + 1;
    a["correct"] = num(a["correct"]) + (correct ? 1 : 0);
    a["score"] = num(a["score"]) + score;
    a["time_ms"] = num(a["time_ms"]) + elapsed;
  }

  const skills = Array.from(bySkill.values());
  for (const s of skills) {
    s["accuracy"] = round1(100.0 * num(s["correct"]) / Math.max(1, num(s["attempts"])));
    s["avg_score"] = round1(num(s["score"]) / Math.max(1, num(s["attempts"])));
  }
  const abilities = Array.from(byAbility.values());
  for (const a of abilities) {
    a["accuracy"] = round1(100.0 * num(a["correct"]) / Math.max(1, num(a["attempts"])));
    a["avg_score"] = round1(num(a["score"]) / Math.max(1, num(a["attempts"])));
  }
  skills.sort((x, y) => {
    const d = num(y["attempts"]) - num(x["attempts"]);
    if (d !== 0) return d;
    return compareText(str(x["skill"]), str(y["skill"]));
  });
  abilities.sort((x, y) => abilityIndex(str(x["ability"])) - abilityIndex(str(y["ability"])));
  return { by_skill: skills, by_ability: abilities };
}

function abilityIndex(id: string): number {
  const i = (ABILITIES as readonly string[]).indexOf(id);
  return i >= 0 ? i : ABILITIES.length;
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** 8 维过程能力 + 知识点到能力的主映射。 */
export function abilityMeta(): Dict {
  return {
    abilities: (ABILITIES as readonly string[]).map((id) => ({ id, name: ABILITY_NAMES[id] })),
    skills: { ...SKILL_ABILITY },
  };
}

// ------------------------------------------------------------ 通用工具

export function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 近似 Python str(v)：null/undefined 用 fallback。 */
export function str(v: unknown, fallback = ""): string {
  if (v === null || v === undefined) return fallback;
  return String(v);
}

/** 近似 Python float(v)：无法解析时用 fallback。 */
export function num(v: unknown, fallback = 0): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : fallback;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

/** 近似 Python int(v)：向零截断。 */
export function int(v: unknown, fallback = 0): number {
  const n = num(v, fallback);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** Python round(x, 1)。 */
export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Python round(x, digits)。 */
export function roundTo(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/** Python range(start, end)：end 不含。 */
export function rangeList(start: number, end: number): number[] {
  const out: number[] = [];
  for (let i = start; i < end; i += 1) out.push(i);
  return out;
}

/** 有符号整数格式化，对齐 Python "%+d"。 */
export function signedInt(n: number): string {
  const i = Math.trunc(n);
  return i >= 0 ? `+${i}` : String(i);
}

// ------------------------------------------------------------ 确定性随机数

function mulberry32Next(state: number): number {
  let t = (state + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return (t ^ (t >>> 14)) >>> 0;
}

/**
 * 替代 Python random.Random(seed) 的确定性 PRNG（mulberry32）。
 * seed 为 null 时退化为 Math.random（不可复现）。
 * 序列与 Python 不必逐题一致，但同一 seed 在同进程内可复现。
 */
export class RNG {
  private seeded: boolean;
  private state: number;

  constructor(seed: number | null = null) {
    this.seeded = typeof seed === "number" && Number.isFinite(seed);
    this.state = this.seeded ? Math.trunc(seed as number) >>> 0 : 0;
  }

  random(): number {
    if (!this.seeded) return Math.random();
    const next = mulberry32Next(this.state);
    this.state = next;
    return next / 4294967296;
  }

  /** 闭区间 [a, b] 的整数。 */
  randint(a: number, b: number): number {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return lo + Math.floor(this.random() * (hi - lo + 1));
  }

  choice<T>(arr: readonly T[]): T {
    if (!arr.length) throw new MathError("随机选择失败：候选为空");
    return arr[this.randint(0, arr.length - 1)] as T;
  }

  /** 原地洗牌，返回同一个数组。 */
  shuffle<T>(arr: T[]): T[] {
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = this.randint(0, i);
      const tmp = arr[i] as T;
      arr[i] = arr[j] as T;
      arr[j] = tmp;
    }
    return arr;
  }

  uniform(a: number, b: number): number {
    return a + (b - a) * this.random();
  }

  /** 等概率无放回抽样，返回新数组。 */
  sample<T>(arr: readonly T[], k: number): T[] {
    const pool = arr.slice();
    const n = Math.min(Math.max(0, k), pool.length);
    for (let i = 0; i < n; i += 1) {
      const j = this.randint(i, pool.length - 1);
      const tmp = pool[i] as T;
      pool[i] = pool[j] as T;
      pool[j] = tmp;
    }
    return pool.slice(0, n);
  }
}

// ------------------------------------------------------------ 观测辅助

/** 标准 CRC32（UTF-8），用于按题目 id 派生 AI 随机种子。 */
export function crc32(text: string): number {
  const bytes = new TextEncoder().encode(text);
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 对齐 Python：(int(base) * 1000003) ^ zlib.crc32(qid)。 */
export function aiSeed(base: number, qid: string): number {
  const product = BigInt(Math.trunc(base)) * 1000003n;
  const mixed = product ^ BigInt(crc32(qid));
  return Number(BigInt.asIntN(32, mixed));
}
