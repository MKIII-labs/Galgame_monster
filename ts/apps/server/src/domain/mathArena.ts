﻿/**
 * 数学竞技场：题库、计算题生成器、对局与期末模拟卷。
 * 对齐 app/math_arena.py（题库与中文文案逐字保留，随机序列不要求与 Python 一致）。
 */
import { randomBytes } from "node:crypto";

import {
  AI_PLAYERS, COURSE_NAMES, COURSE_ORDER, COURSE_PARENT, HUMAN_ID,
  MAX_AI, MathError, ROUND_TTL_SEC, SUBJECT_NAMES,
  RNG, aggregate, aiSeed, int, isDict, num, rangeList, round1, roundTo, signedInt, str,
} from "./mathCore.ts";
import type { Dict } from "./mathCore.ts";
import { record, recordMany } from "./observe.ts";

// ------------------------------------------------------------
// 概念题（人工校验）：每题都带答案、解释与知识点
// ------------------------------------------------------------

export const CONCEPTS: Dict[] = [
  // ---------------- 数学分析 ----------------
  {
    subject: "analysis", kind: "tf", difficulty: 2,
    prompt: "若函数 f 在 x0 可导，则 f 在 x0 连续。",
    answer: true, skill: "连续与可导",
    explain: "可导必连续：f(x)-f(x0) = [f(x)-f(x0)]/(x-x0) · (x-x0) → f'(x0)·0 = 0。",
    ai_hint: "可导是更强的条件，导数存在就说明差商有极限，函数值必须趋于 f(x0)。",
  },
  {
    subject: "analysis", kind: "tf", difficulty: 2,
    prompt: "若函数 f 在 x0 连续，则 f 在 x0 可导。",
    answer: false, skill: "连续与可导",
    explain: "反例：f(x)=|x| 在 x=0 连续，但左右导数分别为 -1 和 1，不可导。",
    ai_hint: "连续只保证函数值不断，不保证差商极限存在；尖点就是反例。",
  },
  {
    subject: "analysis", kind: "tf", difficulty: 2,
    prompt: "单调有界实数列必收敛。",
    answer: true, skill: "数列极限",
    explain: "单调递增且有上界时，上确界就是极限；单调递减同理。",
    ai_hint: "单调 + 有界是实数列收敛的充分条件，这是实数完备性的直接推论。",
  },
  {
    subject: "analysis", kind: "tf", difficulty: 2,
    prompt: "有界实数列必收敛。",
    answer: false, skill: "数列极限",
    explain: "反例：a_n=(-1)^n 有界，但在 -1 与 1 之间振荡，不收敛。",
    ai_hint: "有界只排除了发散到无穷，仍可能来回振荡。",
  },
  {
    subject: "analysis", kind: "tf", difficulty: 3,
    prompt: "若级数 ∑a_n 收敛，则 a_n→0。",
    answer: true, skill: "级数",
    explain: "部分和 S_n 收敛，则 a_n=S_n-S_{n-1}→0。",
    ai_hint: "收敛级数的通项必须趋于 0，这是必要条件。",
  },
  {
    subject: "analysis", kind: "tf", difficulty: 3,
    prompt: "若 a_n→0，则级数 ∑a_n 收敛。",
    answer: false, skill: "级数",
    explain: "反例：调和级数 ∑1/n 发散，但 1/n→0。",
    ai_hint: "通项趋于 0 只是必要条件，不是充分条件；调和级数是最经典的反例。",
  },
  {
    subject: "analysis", kind: "tf", difficulty: 3,
    prompt: "若 f 在 [a,b] 上连续，则 f 在 [a,b] 上黎曼可积。",
    answer: true, skill: "黎曼积分",
    explain: "闭区间上的连续函数一致连续，因此可用振幅和证明可积。",
    ai_hint: "连续函数在闭区间上一定可积，这是黎曼积分的基本定理之一。",
  },
  {
    subject: "analysis", kind: "tf", difficulty: 3,
    prompt: "若 f 在 [a,b] 上黎曼可积，则 f 在 [a,b] 上连续。",
    answer: false, skill: "黎曼积分",
    explain: "反例：阶跃函数在 [0,1] 上可积，但在跳变点不连续。",
    ai_hint: "可积比连续弱得多；有限个不连续点的有界函数仍可积。",
  },
  {
    subject: "analysis", kind: "counter", difficulty: 2,
    prompt: "下列哪个是「连续但不可导」的例子？",
    options: [
      { id: "a", text: "f(x)=|x| 在 x=0" },
      { id: "b", text: "f(x)=x² 在 x=0" },
      { id: "c", text: "f(x)=sin x 在 x=0" },
      { id: "d", text: "f(x)=e^x 在 x=0" },
    ],
    answer: "a", skill: "连续与可导",
    explain: "|x| 在 0 点连续，但左导数为 -1、右导数为 1，不可导。",
    ai_hint: "尖点是最典型的连续不可导例子。",
  },
  {
    subject: "analysis", kind: "counter", difficulty: 2,
    prompt: "下列哪个是「收敛但不单调」的数列？",
    options: [
      { id: "a", text: "a_n=(-1)^n/n（n≥1）" },
      { id: "b", text: "a_n=1/n" },
      { id: "c", text: "a_n=n" },
      { id: "d", text: "a_n=1" },
    ],
    answer: "a", skill: "数列极限",
    explain: "(-1)^n/n 收敛到 0，但正负交替，不单调。",
    ai_hint: "收敛不要求单调，只要项最终靠近极限。",
  },
  {
    subject: "analysis", kind: "counter", difficulty: 2,
    prompt: "下列哪个是「有界但发散」的数列？",
    options: [
      { id: "a", text: "a_n=(-1)^n" },
      { id: "b", text: "a_n=1/n" },
      { id: "c", text: "a_n=n" },
      { id: "d", text: "a_n=0" },
    ],
    answer: "a", skill: "数列极限",
    explain: "(-1)^n 始终在 ±1 之间，有界，但两个子列极限不同，因此发散。",
    ai_hint: "有界 + 振荡 = 发散。",
  },
  {
    subject: "analysis", kind: "counter", difficulty: 3,
    prompt: "下列哪个点满足 f'(x0)=0，但不是极值点？",
    options: [
      { id: "a", text: "f(x)=x³，x0=0" },
      { id: "b", text: "f(x)=x²，x0=0" },
      { id: "c", text: "f(x)=-x²，x0=0" },
      { id: "d", text: "f(x)=|x|，x0=0" },
    ],
    answer: "a", skill: "导数应用",
    explain: "x³ 在 0 点导数为 0，但函数单调递增，0 不是极值点。",
    ai_hint: "驻点不一定是极值点，x³ 是标准反例。",
  },

  // ---------------- 高等代数 ----------------
  {
    subject: "algebra", kind: "tf", difficulty: 2,
    prompt: "两个可逆矩阵之和一定可逆。",
    answer: false, skill: "矩阵运算",
    explain: "反例：I 与 -I 都可逆，但 I+(-I)=0 不可逆。",
    ai_hint: "可逆矩阵的集合对加法不封闭。",
  },
  {
    subject: "algebra", kind: "tf", difficulty: 2,
    prompt: "若 AB=0，则 A=0 或 B=0。",
    answer: false, skill: "矩阵运算",
    explain: "反例：A=[[1,0],[0,0]]，B=[[0,0],[1,0]]，AB=0 但两者都不为零。",
    ai_hint: "矩阵有零因子，不能用实数乘法的消去律。",
  },
  {
    subject: "algebra", kind: "tf", difficulty: 3,
    prompt: "相似矩阵有相同的特征多项式。",
    answer: true, skill: "特征值",
    explain: "若 B=P^{-1}AP，则 det(λI-B)=det(P^{-1}(λI-A)P)=det(λI-A)。",
    ai_hint: "相似变换不改变特征多项式。",
  },
  {
    subject: "algebra", kind: "tf", difficulty: 3,
    prompt: "特征多项式相同的两个矩阵一定相似。",
    answer: false, skill: "特征值",
    explain: "反例：I 与 [[1,1],[0,1]] 的特征多项式都是 (λ-1)²，但二者不相似。",
    ai_hint: "特征多项式相同只能保证特征值相同，不能保证可对角化程度相同。",
  },
  {
    subject: "algebra", kind: "tf", difficulty: 3,
    prompt: "实对称矩阵一定可对角化。",
    answer: true, skill: "对角化",
    explain: "实对称矩阵的特征值全为实数，且不同特征值的特征向量正交，可正交对角化。",
    ai_hint: "谱定理：实对称矩阵可以正交对角化。",
  },
  {
    subject: "algebra", kind: "tf", difficulty: 3,
    prompt: "n 阶方阵若有 n 个线性无关的特征向量，则一定可对角化。",
    answer: true, skill: "对角化",
    explain: "把这 n 个特征向量作为列组成可逆矩阵 P，则 P^{-1}AP 为对角矩阵。",
    ai_hint: "有足够多的线性无关特征向量，就是可对角化的定义。",
  },
  {
    subject: "algebra", kind: "tf", difficulty: 3,
    prompt: "矩阵的秩等于非零特征值的个数（计重数）。",
    answer: false, skill: "秩与特征值",
    explain: "反例：[[0,1],[0,0]] 的秩为 1，但两个特征值都是 0。",
    ai_hint: "幂零矩阵的秩可以大于非零特征值个数。",
  },
  {
    subject: "algebra", kind: "tf", difficulty: 4,
    prompt: "若 A²=A，则 A 一定可对角化。",
    answer: true, skill: "对角化",
    explain: "A 的极小多项式整除 x(x-1)，无重根，因此可对角化。",
    ai_hint: "幂等矩阵的特征值只能是 0 或 1，且极小多项式无重根。",
  },
  {
    subject: "algebra", kind: "tf", difficulty: 2,
    prompt: "行列式为零的方阵一定不可逆。",
    answer: true, skill: "行列式",
    explain: "方阵可逆当且仅当行列式非零。",
    ai_hint: "行列式是判断可逆性最直接的工具。",
  },
  {
    subject: "algebra", kind: "tf", difficulty: 2,
    prompt: "齐次线性方程组有非零解，当且仅当系数矩阵的秩小于未知数个数。",
    answer: true, skill: "线性方程组",
    explain: "解空间维数 = n - rank(A)；有非零解等价于维数 > 0。",
    ai_hint: "秩 < 未知数个数时，自由变量存在，就有非零解。",
  },
  {
    subject: "algebra", kind: "counter", difficulty: 2,
    prompt: "下列哪个矩阵满足 A²=0，但 A≠0？",
    options: [
      { id: "a", text: "[[0,1],[0,0]]" },
      { id: "b", text: "[[1,0],[0,1]]" },
      { id: "c", text: "[[1,0],[0,0]]" },
      { id: "d", text: "[[0,0],[0,0]]" },
    ],
    answer: "a", skill: "矩阵运算",
    explain: "[[0,1],[0,0]]²=0，但矩阵本身非零。",
    ai_hint: "幂零矩阵是 A²=0 但 A≠0 的典型例子。",
  },
  {
    subject: "algebra", kind: "counter", difficulty: 2,
    prompt: "下列哪组矩阵都可逆，但它们的和不可逆？",
    options: [
      { id: "a", text: "I 与 -I" },
      { id: "b", text: "I 与 I" },
      { id: "c", text: "2I 与 3I" },
      { id: "d", text: "I 与 2I" },
    ],
    answer: "a", skill: "矩阵运算",
    explain: "I 与 -I 都可逆，但 I+(-I)=0 不可逆。",
    ai_hint: "找一对互为相反数的可逆矩阵即可。",
  },
  {
    subject: "algebra", kind: "counter", difficulty: 3,
    prompt: "下列哪组矩阵特征多项式相同，但不相似？",
    options: [
      { id: "a", text: "I 与 [[1,1],[0,1]]" },
      { id: "b", text: "I 与 I" },
      { id: "c", text: "diag(1,2) 与 diag(1,2)" },
      { id: "d", text: "[[0,1],[1,0]] 与 diag(1,-1)" },
    ],
    answer: "a", skill: "特征值",
    explain: "二者特征多项式都是 (λ-1)²，但后者不可对角化，与 I 不相似。",
    ai_hint: "特征多项式相同 + 一个可对角化、一个不可对角化，就构成反例。",
  },

  // ---------------- 初等数论 ----------------
  {
    subject: "number", kind: "tf", difficulty: 2,
    prompt: "若 p 是素数，则 √p 是无理数。",
    answer: true, skill: "无理数",
    explain: "若 √p=a/b 为既约分数，则 p b²=a²，故 p|a，进而 p|b，与既约矛盾。",
    ai_hint: "素数的平方根都是无理数，证明用反证法。",
  },
  {
    subject: "number", kind: "tf", difficulty: 2,
    prompt: "两个奇数的平方和一定是偶数。",
    answer: true, skill: "奇偶性",
    explain: "奇数平方仍是奇数，两个奇数之和为偶数。",
    ai_hint: "只看奇偶性即可，不需要具体数值。",
  },
  {
    subject: "number", kind: "tf", difficulty: 2,
    prompt: "若 a² 是偶数，则 a 是偶数。",
    answer: true, skill: "奇偶性",
    explain: "若 a 为奇数，则 a² 为奇数，与 a² 为偶数矛盾。",
    ai_hint: "这是「素数 p 整除 a² 则 p 整除 a」的特例。",
  },
  {
    subject: "number", kind: "tf", difficulty: 2,
    prompt: "若 a|bc 且 gcd(a,b)=1，则 a|c。",
    answer: true, skill: "整除",
    explain: "由 Bézout 定理，存在 x,y 使 ax+by=1；两边乘 c 得 acx+bcy=c，故 a|c。",
    ai_hint: "互素是消去律成立的关键条件。",
  },
  {
    subject: "number", kind: "tf", difficulty: 2,
    prompt: "若 p 是素数且 p|ab，则 p|a 或 p|b。",
    answer: true, skill: "素数",
    explain: "这是欧几里得引理，素数在整数环中是素元。",
    ai_hint: "素数的定义等价于这条整除性质。",
  },
  {
    subject: "number", kind: "tf", difficulty: 3,
    prompt: "若 n 是合数，则 n 必有不超过 √n 的素因子。",
    answer: true, skill: "因数分解",
    explain: "若 n=ab 且 a,b>√n，则 ab>n，矛盾；取较小因子继续分解即得素因子。",
    ai_hint: "试除法只需试到 √n。",
  },
  {
    subject: "number", kind: "tf", difficulty: 3,
    prompt: "若 gcd(a,b)=1，则存在整数 x,y 使 ax+by=1。",
    answer: true, skill: "最大公因数",
    explain: "这是 Bézout 恒等式，可由扩展欧几里得算法构造。",
    ai_hint: "互素等价于 1 在 a,b 的整数线性组合中。",
  },
  {
    subject: "number", kind: "tf", difficulty: 3,
    prompt: "若 a≡b (mod m)，则 a²≡b² (mod m)。",
    answer: true, skill: "同余",
    explain: "a-b 被 m 整除，则 a²-b²=(a-b)(a+b) 也被 m 整除。",
    ai_hint: "同余关系对乘法保持。",
  },
  {
    subject: "number", kind: "tf", difficulty: 3,
    prompt: "若 a²≡b² (mod m)，则 a≡b (mod m)。",
    answer: false, skill: "同余",
    explain: "反例：m=3，a=1，b=2；1²≡4≡2²，但 1≠2 (mod 3)。",
    ai_hint: "平方同余不能直接开方，除非模数是素数且知道符号。",
  },
  {
    subject: "number", kind: "tf", difficulty: 3,
    prompt: "对奇素数 p，同余方程 x²≡1 (mod p) 只有 x≡±1 两个解。",
    answer: true, skill: "二次剩余",
    explain: "x²-1=(x-1)(x+1)≡0；p 是素数，故 p|x-1 或 p|x+1。",
    ai_hint: "模素数时，乘积为 0 意味着至少一个因子为 0。",
  },
  {
    subject: "number", kind: "tf", difficulty: 3,
    prompt: "2 是模 7 的二次剩余。",
    answer: true, skill: "二次剩余",
    explain: "3²=9≡2 (mod 7)，所以 2 是二次剩余。",
    ai_hint: "只需找到一个平方同余于 2 的数。",
  },
  {
    subject: "number", kind: "tf", difficulty: 3,
    prompt: "欧拉函数 φ(n) 对 n>2 一定是偶数。",
    answer: true, skill: "欧拉函数",
    explain: "n>2 时，与 n 互素的数成对出现（a 与 n-a），故 φ(n) 为偶数。",
    ai_hint: "配对论证：a 与 n-a 总是同时互素。",
  },
  {
    subject: "number", kind: "counter", difficulty: 2,
    prompt: "下列哪组 (a,b,m) 满足 a²≡b² (mod m)，但 a≠b (mod m)？",
    options: [
      { id: "a", text: "(1, 2, 3)" },
      { id: "b", text: "(1, 4, 3)" },
      { id: "c", text: "(2, 5, 3)" },
      { id: "d", text: "(0, 0, 5)" },
    ],
    answer: "a", skill: "同余",
    explain: "1²=1，2²=4≡1 (mod 3)，但 1≠2 (mod 3)。",
    ai_hint: "模 3 时 1 和 2 的平方都同余于 1。",
  },
  {
    subject: "number", kind: "counter", difficulty: 3,
    prompt: "下列哪个合数 n 不满足 n | 2^n - 2？",
    options: [
      { id: "a", text: "4" },
      { id: "b", text: "2" },
      { id: "c", text: "3" },
      { id: "d", text: "5" },
    ],
    answer: "a", skill: "费马小定理",
    explain: "2⁴-2=14，14 不能被 4 整除；2、3、5 是素数，不在「合数」范围内。",
    ai_hint: "先确认 n 是合数，再代入计算。",
  },
  {
    subject: "number", kind: "counter", difficulty: 2,
    prompt: "下列哪组 (a,b,c) 满足 a|bc，但 a∤b 且 a∤c？",
    options: [
      { id: "a", text: "(6, 2, 3)" },
      { id: "b", text: "(4, 2, 3)" },
      { id: "c", text: "(5, 2, 3)" },
      { id: "d", text: "(3, 6, 2)" },
    ],
    answer: "a", skill: "整除",
    explain: "6|2×3=6，但 6 不整除 2，也不整除 3。",
    ai_hint: "把 a 拆成两个互不相同的因子，分别放到 b 和 c 里。",
  },

  // ---------------- 抽象代数 ----------------
  {
    subject: "abstract", kind: "tf", difficulty: 2,
    prompt: "每个群都有非平凡子群。",
    answer: false, skill: "子群",
    explain: "反例：素数阶循环群 Z_p 只有 {0} 与自身两个子群。",
    ai_hint: "素数阶群没有中间子群，这是拉格朗日定理的直接推论。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 2,
    prompt: "阿贝尔群的每个子群都是正规子群。",
    answer: true, skill: "正规子群",
    explain: "交换群中 gH=Hg 对任意 g,H 成立，因此每个子群都正规。",
    ai_hint: "正规性要求共轭不变，交换群里共轭就是自身。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 3,
    prompt: "两个正规子群的交集仍是正规子群。",
    answer: true, skill: "正规子群",
    explain: "对 g∈G、x∈H∩K，gxg^{-1} 同时属于 H 与 K，因此属于交集。",
    ai_hint: "正规性对交集保持。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 3,
    prompt: "两个正规子群的并仍是正规子群。",
    answer: false, skill: "正规子群",
    explain: "两个子群的并通常不是子群（不满足加法封闭），更谈不上正规。",
    ai_hint: "子群对并运算不封闭，这是常见误区。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 2,
    prompt: "群同态的核是正规子群。",
    answer: true, skill: "同态",
    explain: "若 φ(g)=e，则 φ(xgx^{-1})=φ(x)eφ(x)^{-1}=e，故核在共轭下不变。",
    ai_hint: "核一定是正规子群，这是第一同构定理的基础。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 3,
    prompt: "群同态的像一定是陪域的正规子群。",
    answer: false, skill: "同态",
    explain: "反例：S_3 的一个 2 阶子群到 S_3 的包含映射，其像不是 S_3 的正规子群。",
    ai_hint: "像在陪域里只是子群，不一定正规；它在像自身中当然正规。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 3,
    prompt: "指数为 2 的子群一定正规。",
    answer: true, skill: "正规子群",
    explain: "指数为 2 时只有两个左陪集，左陪集与右陪集相同，因此正规。",
    ai_hint: "指数 2 是非常强的条件，直接推出正规。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 3,
    prompt: "S_n 的中心在 n≥3 时是平凡的。",
    answer: true, skill: "群中心",
    explain: "n≥3 时，任何非恒等置换都会移动某个元素，可构造另一个置换与之不交换。",
    ai_hint: "对称群的中心只有恒等元。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 2,
    prompt: "每个置换都可以写成对换的乘积。",
    answer: true, skill: "置换",
    explain: "任意轮换 (a1 a2 … ak) 可写成 (a1 ak)…(a1 a2)，而任意置换可分解为轮换。",
    ai_hint: "对换是置换群的基本生成元。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 2,
    prompt: "对换的乘积一定是偶置换。",
    answer: false, skill: "置换",
    explain: "单个对换就是奇置换，它本身就是「对换的乘积」。",
    ai_hint: "奇偶性看对换的个数，单个对换是奇数个。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 2,
    prompt: "Z_n 的每个子群都是循环群。",
    answer: true, skill: "循环群",
    explain: "循环群的子群仍循环；Z_n 的子群由某个 d|n 生成，形如 dZ_n。",
    ai_hint: "循环群的子群保持循环性。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 3,
    prompt: "两个循环群的直积一定循环。",
    answer: false, skill: "循环群",
    explain: "反例：Z_2×Z_2 不是循环群，因为不存在 4 阶元素。",
    ai_hint: "直积循环需要两个群的阶互素。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 3,
    prompt: "有限整环一定是域。",
    answer: true, skill: "整环",
    explain: "有限整环中非零元乘以整个环的映射是单射，从而是满射，故每个非零元可逆。",
    ai_hint: "有限性把「无零因子」升级成了「可逆」。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 3,
    prompt: "整环的子环一定是整环。",
    answer: true, skill: "整环",
    explain: "子环继承加法与乘法，且整环没有零因子，子环自然也没有。",
    ai_hint: "无零因子是向下遗传的性质。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 3,
    prompt: "理想的并一定是理想。",
    answer: false, skill: "理想",
    explain: "两个理想的并通常对加法不封闭；例如 2Z ∪ 3Z 不包含 2+3=5。",
    ai_hint: "理想对加法要求封闭，并集通常做不到。",
  },
  {
    subject: "abstract", kind: "tf", difficulty: 4,
    prompt: "素理想一定是极大理想。",
    answer: false, skill: "理想",
    explain: "反例：Z[x] 中的 (x) 是素理想，但不是极大理想，因为 (x)⊂(x,2)⊂Z[x]。",
    ai_hint: "只有在 PID 中，非零素理想才一定极大。",
  },
  {
    subject: "abstract", kind: "counter", difficulty: 2,
    prompt: "下列哪个群没有非平凡子群？",
    options: [
      { id: "a", text: "Z_5" },
      { id: "b", text: "Z_6" },
      { id: "c", text: "Z_4" },
      { id: "d", text: "S_3" },
    ],
    answer: "a", skill: "子群",
    explain: "Z_5 是素数阶循环群，只有 {0} 与自身两个子群。",
    ai_hint: "素数阶群一定没有中间子群。",
  },
  {
    subject: "abstract", kind: "counter", difficulty: 2,
    prompt: "下列哪组循环群的直积不是循环群？",
    options: [
      { id: "a", text: "Z_2 × Z_2" },
      { id: "b", text: "Z_2 × Z_3" },
      { id: "c", text: "Z_3 × Z_5" },
      { id: "d", text: "Z_5 × Z_7" },
    ],
    answer: "a", skill: "循环群",
    explain: "Z_2×Z_2 的每个非零元阶都是 2，没有 4 阶元，因此不循环。",
    ai_hint: "两个 2 阶循环群的直积不是循环群。",
  },
  {
    subject: "abstract", kind: "counter", difficulty: 3,
    prompt: "下列哪个映射的像不是陪域的正规子群？",
    options: [
      { id: "a", text: "S_3 的一个 2 阶子群到 S_3 的包含映射" },
      { id: "b", text: "A_3 到 S_3 的包含映射" },
      { id: "c", text: "det: GL_2(R) → R*" },
      { id: "d", text: "sgn: S_3 → {±1}" },
    ],
    answer: "a", skill: "同态",
    explain: "S_3 的 2 阶子群不是正规子群，因此其包含映射的像不正规。",
    ai_hint: "包含映射的像就是子群本身，找非正规子群即可。",
  },
  {
    subject: "abstract", kind: "counter", difficulty: 2,
    prompt: "下列哪个置换是奇置换？",
    options: [
      { id: "a", text: "(1 2)" },
      { id: "b", text: "(1 2)(3 4)" },
      { id: "c", text: "(1 2 3)" },
      { id: "d", text: "恒等置换" },
    ],
    answer: "a", skill: "置换",
    explain: "(1 2) 是一个对换，属于奇置换；(1 2)(3 4) 与 (1 2 3) 都是偶置换。",
    ai_hint: "对换个数为奇数就是奇置换。",
  },
  // ---------------- 离散数学 ----------------
  {
    subject: "discrete", kind: "tf", difficulty: 2,
    prompt: "集合 A 上的等价关系把 A 划分成互不相交的等价类。",
    answer: true, skill: "等价关系",
    explain: "自反、对称、传递保证每个元素属于唯一等价类，等价类两两不交且并为 A。",
    ai_hint: "等价关系 ↔ 划分，这是同一个东西的两种说法。",
  },
  {
    subject: "discrete", kind: "tf", difficulty: 2,
    prompt: "集合 A 上的任意二元关系都是等价关系。",
    answer: false, skill: "等价关系",
    explain: "反例：整数上的 < 不自反（a<a 不成立），因此不是等价关系。",
    ai_hint: "等价关系要同时满足自反、对称、传递三条。",
  },
  {
    subject: "discrete", kind: "tf", difficulty: 3,
    prompt: "若 R 是集合 A 上的偏序关系，则 A 中任意两个元素都可以比较。",
    answer: false, skill: "集合与关系",
    explain: "偏序只要求自反、反对称、传递；全序才要求任意两元素可比。反例：集合包含关系下 {1} 与 {2} 不可比。",
    ai_hint: "偏序 ≠ 全序，哈斯图上有不可比元素很常见。",
  },
  {
    subject: "discrete", kind: "tf", difficulty: 3,
    prompt: "若 |A|=n，则 A 上共有 2^(n²) 个二元关系。",
    answer: true, skill: "集合与关系",
    explain: "二元关系是 A×A 的子集，而 |A×A|=n²，子集数为 2^(n²)。",
    ai_hint: "关系就是笛卡尔积的子集，数子集即可。",
  },
  {
    subject: "discrete", kind: "tf", difficulty: 2,
    prompt: "树是无圈连通图。",
    answer: true, skill: "树",
    explain: "这是树的等价定义之一：连通且无圈；n 个顶点的树恰有 n-1 条边。",
    ai_hint: "无圈保证没有多余路径，连通保证整体是一块。",
  },
  {
    subject: "discrete", kind: "tf", difficulty: 3,
    prompt: "连通图 G 恰有两个奇度顶点，则 G 没有欧拉回路，但存在欧拉路径。",
    answer: true, skill: "欧拉图",
    explain: "欧拉回路要求所有顶点度数为偶数；恰有两个奇度顶点时可以一笔画，起终点为这两个奇度点。",
    ai_hint: "0 个奇度点 ↔ 欧拉回路；2 个奇度点 ↔ 欧拉路径。",
  },
  {
    subject: "discrete", kind: "tf", difficulty: 3,
    prompt: "非平凡连通图是欧拉图，当且仅当它的每个顶点度数都是偶数。",
    answer: true, skill: "欧拉图",
    explain: "欧拉定理：连通图存在经过每条边恰好一次的闭迹，等价于所有顶点度数为偶数。",
    ai_hint: "每次进入一个顶点就要从它离开，度数必须成对消耗。",
  },
  {
    subject: "discrete", kind: "counter", difficulty: 2,
    prompt: "下列哪个是整数集上的等价关系？",
    options: [
      { id: "a", text: "a ≡ b (mod 3)" },
      { id: "b", text: "a < b" },
      { id: "c", text: "a + b 为奇数" },
      { id: "d", text: "a 是 b 的倍数" },
    ],
    answer: "a", skill: "等价关系",
    explain: "同余模 3 满足自反、对称、传递；< 不自反，a+b 为奇数不自反，倍数关系不对称。",
    ai_hint: "逐个检查自反、对称、传递，先看自反最省事。",
  },
  {
    subject: "discrete", kind: "counter", difficulty: 2,
    prompt: "下列哪个图不是树？",
    options: [
      { id: "a", text: "三角形 K_3" },
      { id: "b", text: "一条边 K_2" },
      { id: "c", text: "单顶点图" },
      { id: "d", text: "4 个顶点的路径 P_4" },
    ],
    answer: "a", skill: "树",
    explain: "K_3 有圈，删掉任一条边仍连通，不满足树的无圈要求。",
    ai_hint: "树不能有圈；三角形是最小的圈。",
  },
  {
    subject: "discrete", kind: "counter", difficulty: 2,
    prompt: "下列哪个图存在欧拉回路？",
    options: [
      { id: "a", text: "K_5" },
      { id: "b", text: "K_4" },
      { id: "c", text: "路径 P_3" },
      { id: "d", text: "星形图 K_{1,3}" },
    ],
    answer: "a", skill: "欧拉图",
    explain: "K_5 每个顶点度为 4（偶数）且连通，存在欧拉回路；K_4 度为 3，P_3 与 K_{1,3} 都有奇度顶点。",
    ai_hint: "先数每个顶点的度数，全偶才可能有欧拉回路。",
  },
  {
    subject: "discrete", kind: "counter", difficulty: 2,
    prompt: "下列哪个命题公式是重言式？",
    options: [
      { id: "a", text: "p ∨ ¬p" },
      { id: "b", text: "p ∧ ¬p" },
      { id: "c", text: "p → ¬p" },
      { id: "d", text: "p ↔ ¬p" },
    ],
    answer: "a", skill: "命题逻辑",
    explain: "排中律 p∨¬p 恒真；p∧¬p 恒假，p→¬p 在 p 真时为假，p↔¬p 恒假。",
    ai_hint: "重言式对所有赋值都为真，代 p=真、p=假各试一次。",
  },
];

// ------------------------------------------------------------
// 新增课程的题库元信息：提示 / 考试套路 / 应用场景
// ------------------------------------------------------------

export const SUBJECT_HINTS: Record<string, Record<string, string[]>> = {
  analysis: {
    tf: ["先分清条件与结论的方向：是「谁推谁」。", "尝试用尖点、振荡数列、调和级数这类最小反例。"],
    counter: ["逐项检查是否真的满足题干前提。", "把候选代入定义，重点看边界与退化情形。"],
  },
  algebra: {
    tf: ["先确认命题对加法、乘法或相似变换是否保持。", "用 2×2 矩阵、对角矩阵或幂零矩阵构造最小反例。"],
    counter: ["先排除明显不满足前提的选项。", "把候选代入矩阵运算或特征多项式验证。"],
  },
  number: {
    tf: ["先看整除、互素、同余各自的条件。", "用最小合数或小模数代入检验。"],
    counter: ["逐项检查整除/同余关系是否成立。", "注意「合数」「互素」「模数」这些前提。"],
  },
  abstract: {
    tf: ["先回到子群、正规子群、同态核的定义。", "用低阶群（Z_4、Z_2×Z_2、S_3）构造反例。"],
    counter: ["先确认选项里的对象是否构成群/子群。", "用拉格朗日定理或元素阶排除选项。"],
  },
  probability: {
    tf: ["先写出事件及概率公式，区分条件概率与联合概率。", "检查是否用到独立性、全概率或 Bayes 公式。"],
    counter: ["先逐项检查事件关系是否符合题干。", "把候选代入 P(A∩B)=P(A)P(B) 或条件概率公式。"],
  },
  statistics: {
    tf: ["先分清总体参数与样本统计量。", "回到无偏性、置信区间或假设检验的定义。"],
    counter: ["先看统计量的定义与适用条件。", "用无偏性、标准误或检验规则逐项排除。"],
  },
  ode: {
    tf: ["先判断方程类型：可分离、一阶线性还是常系数。", "把候选解代回方程与初值条件检验。"],
    counter: ["先看方程阶数与线性/非线性。", "把候选函数求导后代入原方程。"],
  },
  complex: {
    tf: ["先看解析性、Cauchy–Riemann 方程与奇点类型。", "注意辐角的多值性和积分方向。"],
    counter: ["先判断函数在指定点附近是否可导。", "用 CR 方程或留数公式逐项验证。"],
  },
  geometry: {
    tf: ["先画图，写出向量、平面或直线方程。", "用点积、叉积或距离公式验证。"],
    counter: ["先写出每个选项对应的方程或向量。", "代入垂直、平行、过点等条件检查。"],
  },
  numerical: {
    tf: ["先判断用的是哪个公式及其误差阶。", "注意收敛条件、迭代次数和有效数字。"],
    counter: ["先看方法是否需要导数、是否保证收敛。", "比较代数精度或误差阶排除选项。"],
  },
  modeling: {
    tf: ["先写清假设、变量和单位。", "把文字条件翻译成方程，再检查结果是否合理。"],
    counter: ["先明确题目问的是模型选择还是指标含义。", "用假设、量纲和适用条件逐项排除。"],
  },
};

export const EXAM_TIPS: Record<string, string> = {
  analysis: "极限/积分题先写存在条件再算；端点、符号和取整是常见丢分点。",
  algebra: "先看秩与特征值，再决定用消元、对角化还是相似不变量。",
  number: "先分解质因数或看模数，再用同余性质；注意 gcd=1 的前提。",
  abstract: "先找子群/正规性/同态核的定义，再用最小反例。",
  probability: "先画事件树或列联合概率表，再套全概率/Bayes；注意条件概率的分母。",
  statistics: "先写清 H0/H1 与统计量，再查分布；区间估计注意标准误。",
  ode: "先分类再套通解，最后用初值定常数并代回检验。",
  complex: "先判解析性，再算留数；围道积分注意方向和奇点是否在内部。",
  geometry: "先建坐标系/写方程，再用点积叉积；法向量不唯一。",
  numerical: "先看误差阶和收敛条件，再代数；迭代题注意停止准则。",
  modeling: "先写假设与单位，再建模；最后做量纲和合理性检验。",
};

// 已有计算题的提示按「知识点」给，避免所有题都退化成同一句空话
export const SKILL_HINTS: Record<string, string[]> = {
  "最大公因数": ["用辗转相除：用较小数除较大数，余数继续。", "最后一次非零余数就是最大公因数。"],
  "欧拉函数": ["先把 n 分解成素数幂。", "φ(n)=n∏(1-1/p)，逐个素因子相乘。"],
  "模逆": ["解 ax+my=1，用扩展欧几里得。", "把 x 取模 m，得到 0..m-1 的逆元。"],
  "模幂": ["把指数拆成二进制，逐次平方取模。", "每一步只保留 mod m 的余数。"],
  "因数个数": ["先把 n 写成 ∏p^e。", "因数个数=∏(e+1)。"],
  "中国剩余定理": ["两个模数互素，可以分别处理。", "在 0..mn-1 内找同时满足两式的最小解。"],
  "二次剩余": ["用欧拉判别法算 a^((p-1)/2) mod p。", "1 表示剩余，-1 表示非剩余，0 表示整除。"],
  "行列式": ["二阶用主对角积减副对角积。", "三阶按一行展开，注意代数余子式符号。"],
  "矩阵的秩": ["做初等行变换，化成阶梯形。", "非零行的数量就是秩。"],
  "特征值": ["解 det(λI-A)=0。", "二阶可用 λ²-tr(A)λ+det(A)=0。"],
  "矩阵的迹": ["迹等于主对角线元素之和。", "不要把非对角元加进去。"],
  "线性方程组": ["先看系数行列式是否非零。", "用消元或克拉默法则求 x。"],
  "零空间": ["零度 = 未知数个数 - 秩。", "先求矩阵的秩。"],
  "极限": ["先判断是 0/0、∞/∞ 还是重要极限。", "用等价无穷小或最高次项系数。"],
  "导数": ["幂函数求导：x^n → n x^(n-1)。", "先求导函数，再代入 x 值。"],
  "定积分": ["先找原函数。", "代入上下限相减，注意符号。"],
  "级数": ["等比级数求和 1/(1-r)，要求 |r|<1。", "先确认公比 r。"],
  "泰勒展开": ["e^x 的系数是 1/n!。", "不要漏掉阶乘。"],
  "元素阶": ["在 Z_n 中，元素 a 的阶 = n/gcd(n,a)。", "先算 gcd。"],
  "子群": ["循环群的子群与 n 的正因数一一对应。", "先数 n 的因数个数。"],
  "同态核": ["核的大小 = gcd(n,m)。", "先算两个阶的最大公因数。"],
  "对称群": ["|S_n|=n!。", "从 n 乘到 1。"],
  "初等交换群": ["除零元外每个元素的阶都是 2。", "总数 2^k 减去零元。"],
};

// 给老题库补上「用在哪」，让刷题不只停在符号层面
export const SCENE_BY_SKILL: Record<string, string> = {
  "最大公因数": "分数约分、密码学中的模运算",
  "欧拉函数": "RSA 加密与互素计数",
  "模逆": "密码学与同余方程求解",
  "模幂": "RSA、哈希与快速幂",
  "因数个数": "整数分解、约数枚举",
  "中国剩余定理": "周期排班、历法与编码",
  "二次剩余": "密码学与数论算法",
  "行列式": "图像变换、线性方程组",
  "矩阵的秩": "数据降维、方程组可解性",
  "特征值": "振动分析、PCA、稳定性",
  "矩阵的迹": "相似不变量与特征值之和",
  "线性方程组": "电路、配平与经济均衡",
  "零空间": "数据压缩与解空间",
  "极限": "瞬时速度、连续复利",
  "导数": "边际成本、速度与最优化",
  "定积分": "面积、累积量与概率",
  "级数": "复利、信号展开",
  "泰勒展开": "近似计算与误差估计",
  "元素阶": "循环群与密码学",
  "子群": "对称性与结构分解",
  "同态核": "信息损失与编码",
  "对称群": "排列组合与魔方",
  "初等交换群": "二进制向量空间",
};

export function splitSteps(text: unknown): string[] {
  const raw = str(text);
  const parts = raw.split(/[。；;\n]/).map((p) => p.replace(/^[ \t\r\n。；;.]+|[ \t\r\n。；;.]+$/g, ""));
  const out = parts.filter((p) => p);
  return out.length ? out : (raw ? [raw] : []);
}

export function defaultHints(q: Dict): string[] {
  const kind = str(q["kind"], "calc");
  if (kind === "calc") {
    return SKILL_HINTS[str(q["skill"])] ?? [
      "先确定这题考的定义/公式，再整理已知量。",
      "代入时注意符号、单位和取整要求。"];
  }
  const table = SUBJECT_HINTS[str(q["subject"])] ?? {};
  return table[kind] ?? ["先回到相关定义，逐项检查条件。",
    "尝试用最小反例或边界情形检验。"];
}

/** 把大学科 + 知识点映射到选课粒度；数学分析/高等代数按学期拆分。 */
export function courseOf(subject: unknown, skill: unknown): string | null {
  const subj = str(subject);
  const sk = str(skill);
  if (subj === "analysis") {
    if (["数列极限", "连续与可导", "导数应用", "极限", "导数"].includes(sk)) {
      return "analysis1";
    }
    if (["级数", "黎曼积分", "定积分", "泰勒展开"].includes(sk)) {
      return "analysis2";
    }
    return "analysis3";
  }
  if (subj === "algebra") {
    if (["矩阵运算", "行列式", "线性方程组", "矩阵的秩",
      "零空间", "多项式"].includes(sk)) {
      return "algebra1";
    }
    return "algebra2";
  }
  return subj in COURSE_NAMES ? subj : null;
}

/** 补齐提示、步骤、考试套路与应用场景；题库和生成器都可以只写核心字段。 */
export function decorate(q: Dict): Dict {
  q["course"] = q["course"] || courseOf(q["subject"], str(q["skill"]));
  const hints = q["hints"];
  q["hints"] = (Array.isArray(hints) && hints.length ? hints : defaultHints(q)).slice(0, 2);
  const steps = q["steps"];
  const rawSteps = Array.isArray(steps) && steps.length ? steps : splitSteps(q["explain"]);
  q["steps"] = rawSteps.slice(0, 6);
  q["exam_tip"] = q["exam_tip"] || EXAM_TIPS[str(q["subject"])] || "";
  q["scene"] = q["scene"] || SCENE_BY_SKILL[str(q["skill"])] || "";
  q["ai_hint"] = q["ai_hint"] || q["explain"] || "";
  return q;
}

function cTf(
  subject: string, prompt: string, answer: unknown, skill: string, explain: string,
  difficulty = 2, hints: string[] | null = null, examTip = "", scene = "",
  aiHint: string | null = null,
): Dict {
  return {
    subject, kind: "tf", difficulty,
    prompt, answer: Boolean(answer), skill,
    explain, ai_hint: aiHint || explain,
    hints: hints || [], exam_tip: examTip, scene,
  };
}

function cCounter(
  subject: string, prompt: string, options: Array<[string, string]>, answer: string,
  skill: string, explain: string, difficulty = 2, hints: string[] | null = null,
  examTip = "", scene = "", aiHint: string | null = null,
): Dict {
  return {
    subject, kind: "counter", difficulty,
    prompt, skill, explain,
    ai_hint: aiHint || explain, hints: hints || [],
    exam_tip: examTip, scene,
    options: options.map(([i, t]) => ({ id: i, text: t })),
    answer,
  };
}

// ------------------------------------------------------------
// 概率论 / 数理统计（人工校验）
// ------------------------------------------------------------

CONCEPTS.push(
  cTf("probability", "若 P(A)>0 且 P(B|A)=P(B)，则 A 与 B 相互独立。", true,
    "条件概率与独立性",
    "由 P(B|A)=P(A∩B)/P(A)=P(B)，两边乘 P(A) 得 P(A∩B)=P(A)P(B)。",
    2, null, "", "抽奖、质检中的独立重复试验"),
  cTf("probability", "互斥事件一定相互独立。", false,
    "互斥与独立",
    "互斥时 P(A∩B)=0；只有 P(A) 或 P(B) 为 0 时才等于 P(A)P(B)，否则不独立。",
    2, ["独立要求 P(A∩B)=P(A)P(B)。", "互斥时 P(A∩B) 等于多少？"]),
  cTf("probability", "若 A 与 B 独立，则 A 与 B 的对立事件也独立。", true,
    "独立性",
    "P(A∩B^c)=P(A)-P(A∩B)=P(A)-P(A)P(B)=P(A)(1-P(B))。",
    3),
  cTf("probability", "若随机变量 X 的方差存在，则 E(X) 一定存在。", true,
    "期望与方差",
    "方差有限说明 E(X²) 有限；由 Cauchy–Schwarz，E|X|≤sqrt(E(X²))，故 E(X) 存在。",
    3, null, "", "风险度量中先确认期望是否存在"),
  cTf("probability", "若 X 与 Y 不相关，则 X 与 Y 独立。", false,
    "相关与独立",
    "不相关只说明 Cov(X,Y)=0；例如 X~U(-1,1)、Y=X²，E(XY)=0，但 Y 由 X 决定。",
    3, ["不相关只排除线性相关。", "找一个 Y 由 X 决定但协方差为 0 的例子。"]),
  cCounter("probability", "下列哪组事件互斥但不独立？",
    [["a", "掷骰子：A={1}，B={2}"],
      ["b", "两次独立掷硬币：A=第一次正面，B=第二次正面"],
      ["c", "掷骰子：A=偶数，B={6}"],
      ["d", "掷骰子：A={1}，B=奇数"]], "a",
    "互斥与独立",
    "A、B 不能同时发生，P(A∩B)=0；但 P(A)P(B)=1/36≠0，所以不独立。",
    2, null, "", "抽签与中奖概率"),
  cCounter("probability", "下列哪个随机变量是离散型？",
    [["a", "二项分布 B(n,p)"], ["b", "正态分布 N(μ,σ²)"],
      ["c", "均匀分布 U(0,1)"], ["d", "指数分布 Exp(λ)"]], "a",
    "随机变量类型",
    "二项分布只取 0,1,…,n 这些离散值；其余三种都是连续型。",
    1),
  cCounter("probability", "下列哪项成立时，P(A|B)=P(A)（P(B)>0）？",
    [["a", "A 与 B 独立"], ["b", "A 与 B 互斥"],
      ["c", "A 是 B 的子事件"], ["d", "B 是 A 的子事件"]], "a",
    "条件概率",
    "独立时 P(A|B)=P(A∩B)/P(B)=P(A)P(B)/P(B)=P(A)。",
    2),

  cTf("statistics", "样本均值是总体均值的无偏估计。", true,
    "无偏估计",
    "E(X̄)=E((X1+…+Xn)/n)=nμ/n=μ，因此样本均值无偏。",
    2, null, "", "用样本推断总体平均收入"),
  cTf("statistics", "样本方差 S²=(1/n)Σ(Xi-X̄)² 是总体方差的无偏估计。", false,
    "无偏估计",
    "分母用 n 的样本方差是有偏的；无偏估计应除以 n-1（贝塞尔校正）。",
    3, ["无偏性看 E(S²) 是否等于 σ²。", "想一想自由度为什么少了一个。"]),
  cTf("statistics", "95% 置信区间的含义是「真实参数以 95% 的概率落在该区间内」。", false,
    "置信区间",
    "频率派解释：重复抽样构造区间，约 95% 的区间会覆盖真实参数；参数本身不是随机变量。",
    3, null, "", "A/B 测试与民意调查"),
  cTf("statistics", "假设检验中，p 值小于显著性水平 α 时拒绝原假设。", true,
    "假设检验",
    "p 值是在 H0 成立时出现当前或更极端结果的概率；p<α 时拒绝 H0。",
    2),
  cTf("statistics", "p 值是原假设为真的概率。", false,
    "假设检验",
    "p 值不是 P(H0 为真)，而是在 H0 下观察到当前数据的概率。",
    3, ["p 值的条件概率方向是什么？", "它是「H0 成立时数据有多极端」，不是「H0 有多真」。"]),
  cCounter("statistics", "下列哪个是总体方差的无偏估计？",
    [["a", "1/(n-1) Σ(Xi-X̄)²"], ["b", "1/n Σ(Xi-X̄)²"],
      ["c", "样本极差"], ["d", "样本中位数"]], "a",
    "无偏估计",
    "除以 n-1 的样本方差满足 E(S²)=σ²；除以 n 的版本有偏。",
    2),
  cCounter("statistics", "其他条件不变，下列哪项会缩短置信区间？",
    [["a", "增大样本量"], ["b", "提高置信水平"],
      ["c", "增大总体方差"], ["d", "减小样本量"]], "a",
    "置信区间",
    "区间半宽与 σ/√n 成正比；样本量增大，标准误变小，区间变窄。",
    2, null, "", "实验设计：多采样能提高估计精度"),
  cCounter("statistics", "下列哪项是极大似然估计的特点？",
    [["a", "使观测数据出现的似然函数最大"], ["b", "一定无偏"],
      ["c", "一定是最小方差估计"], ["d", "只适用于正态分布"]], "a",
    "极大似然",
    "MLE 的定义就是最大化似然函数；它不一定无偏，也不一定最小方差。",
    2),
);

// ------------------------------------------------------------
// 常微分方程 / 复变函数 / 解析几何（人工校验）
// ------------------------------------------------------------

CONCEPTS.push(
  cTf("ode", "初值问题 y'=y，y(0)=0 的唯一解是 y=0。", true,
    "初值问题",
    "y=0 满足方程与初值；由解的存在唯一性（或分离变量）可知它是唯一解。",
    2, null, "", "无初始扰动时系统保持在平衡态"),
  cTf("ode", "一阶线性方程 y'+P(x)y=Q(x) 可用积分因子 e^{∫P(x)dx} 求解。", true,
    "一阶线性方程",
    "两边乘积分因子后，左边化为 (e^{∫P dx} y)'，再积分即可。",
    2),
  cTf("ode", "二阶线性齐次方程的两个解之和仍是解。", true,
    "线性方程",
    "若 L[y1]=0、L[y2]=0，则 L[y1+y2]=L[y1]+L[y2]=0。",
    2),
  cTf("ode", "若 y1、y2 线性相关，则它们的 Wronskian 恒为 0。", true,
    "Wronskian",
    "线性相关时 y2=Cy1，W=y1y2'-y1'y2=y1(Cy1')-y1'(Cy1)=0。",
    3),
  cTf("ode", "方程 y''+y=0 的通解是 C1 cos x + C2 sin x。", true,
    "二阶常系数方程",
    "特征方程 r²+1=0 的根为 ±i，因此通解为 C1 cos x+C2 sin x。",
    2),
  cCounter("ode", "下列哪个是 y'=2y 的解？",
    [["a", "y=e^{2x}"], ["b", "y=e^{-2x}"],
      ["c", "y=2x"], ["d", "y=x²"]], "a",
    "一阶方程",
    "对 y=e^{2x} 求导得 y'=2e^{2x}=2y。",
    1),
  cCounter("ode", "下列哪组函数在 R 上线性无关？",
    [["a", "{e^x, e^{2x}}"], ["b", "{x, 2x}"],
      ["c", "{1, sin²x+cos²x}"], ["d", "{e^x, 2e^x}"]], "a",
    "线性相关与无关",
    "e^x 与 e^{2x} 的比值不是常数，Wronskian 非零；其余各组都成比例。",
    2),
  cCounter("ode", "下列哪个方程是一阶线性方程？",
    [["a", "y'+2xy=x"], ["b", "y'=y²"],
      ["c", "y''+y=0"], ["d", "y'=sin y"]], "a",
    "方程分类",
    "y'+2xy=x 对 y 及其导数都是一次的；其余分别是一阶非线性、二阶、非线性。",
    2),

  cTf("complex", "对任意复数 z1、z2，有 |z1 z2|=|z1||z2|。", true,
    "复数的模",
    "若 z1=r1e^{iθ1}、z2=r2e^{iθ2}，则 z1z2=r1r2e^{i(θ1+θ2)}，模相乘。",
    1, null, "", "信号处理中的幅度相乘"),
  cTf("complex", "arg(z1z2)=arg z1+arg z2（mod 2π）。", true,
    "复数的辐角",
    "由指数形式相乘直接得到；注意辐角要按模 2π 理解。",
    2),
  cTf("complex", "解析函数一定满足 Cauchy–Riemann 方程。", true,
    "Cauchy–Riemann 方程",
    "解析意味着复可导，比较实部与虚部的偏导即得 u_x=v_y、u_y=-v_x。",
    2),
  cTf("complex", "若 u、v 满足 Cauchy–Riemann 方程，则 f=u+iv 一定解析。", false,
    "解析性判定",
    "还需要偏导数连续（或 f 可微）；仅逐点满足 CR 不足以保证在邻域内解析。",
    4, ["CR 方程是必要条件还是充分条件？", "想一想 |z|² 在 0 点满足 CR 但只在一点可导。"]),
  cTf("complex", "e^z 在复平面上处处解析。", true,
    "初等解析函数",
    "e^z=e^x(cos y+i sin y)，实虚部偏导连续且满足 CR 方程。",
    2),
  cCounter("complex", "下列哪个函数在 z=0 处解析？",
    [["a", "e^z"], ["b", "1/z"], ["c", "\\bar z"], ["d", "|z|²"]], "a",
    "解析函数",
    "e^z 处处解析；1/z 在 0 无定义，\\bar z 不满足 CR，|z|² 只在 0 点满足 CR 而不在邻域解析。",
    2),
  cCounter("complex", "沿逆时针单位圆积分，下列哪个等于 2πi？",
    [["a", "∮ 1/z dz"], ["b", "∮ 1/z² dz"],
      ["c", "∮ z dz"], ["d", "∮ \\bar z dz"]], "a",
    "围道积分",
    "1/z 在单位圆内有一个一阶极点，留数为 1，积分 2πi·Res=2πi；1/z² 的留数为 0。",
    3),
  cCounter("complex", "下列哪个点是 1/(z²+1) 的奇点？",
    [["a", "z=i"], ["b", "z=0"], ["c", "z=1"], ["d", "z=-1"]], "a",
    "奇点",
    "z²+1=(z-i)(z+i)，奇点为 ±i；选项中只有 i。",
    2),

  cTf("geometry", "两个非零向量点积为 0，则它们垂直。", true,
    "向量点积",
    "u·v=|u||v|cos θ=0，且 |u|、|v| 非零，所以 cos θ=0，θ=90°。",
    1),
  cTf("geometry", "两个非零向量叉积为 0，则它们平行。", true,
    "向量叉积",
    "|u×v|=|u||v|sin θ=0，非零向量只能 sin θ=0，即 θ=0 或 π。",
    2),
  cTf("geometry", "平面的法向量是唯一的。", false,
    "平面方程",
    "法向量的任意非零倍数仍是法向量；平面方程也不唯一。",
    2),
  cTf("geometry", "点到平面的距离公式中，分母是法向量的模。", true,
    "点到平面距离",
    "距离 d=|ax0+by0+cz0+d|/sqrt(a²+b²+c²)，分母正是法向量 (a,b,c) 的模。",
    2),
  cTf("geometry", "旋转不改变向量长度。", true,
    "旋转变换",
    "旋转矩阵是正交矩阵，保持内积与长度。",
    2, null, "", "机器人姿态变换、图形旋转"),
  cCounter("geometry", "下列哪组向量垂直？",
    [["a", "(1,2,3) 与 (1,1,-1)"], ["b", "(1,0,0) 与 (1,1,1)"],
      ["c", "(0,1,0) 与 (1,1,1)"], ["d", "(0,0,1) 与 (1,1,1)"]], "a",
    "向量垂直",
    "(1,2,3)·(1,1,-1)=1+2-3=0；其余点积分别为 1、1、1。",
    2),
  cCounter("geometry", "下列哪个平面过原点？",
    [["a", "2x+3y-z=0"], ["b", "2x+3y-z=1"],
      ["c", "x=1"], ["d", "z=2"]], "a",
    "平面方程",
    "把 (0,0,0) 代入，只有 2x+3y-z=0 成立。",
    1),
  cCounter("geometry", "下列哪个方程表示球面？",
    [["a", "x²+y²+z²=4"], ["b", "x²+y²-z²=1"],
      ["c", "x+y+z=1"], ["d", "xy=1"]], "a",
    "二次曲面",
    "x²+y²+z²=4 是球心在原点、半径为 2 的球面；b 是双曲面，c 是平面，d 是双曲柱面。",
    2),
);

// ------------------------------------------------------------
// 数值分析 / 数学建模（人工校验）
// ------------------------------------------------------------

CONCEPTS.push(
  cTf("numerical", "绝对误差有量纲，相对误差无量纲。", true,
    "误差",
    "绝对误差带被测量量的单位；相对误差是绝对误差与真值之比，通常用百分数表示。",
    2),
  cTf("numerical", "若函数在区间上连续且两端异号，二分法一定收敛，但通常是线性收敛。", true,
    "二分法",
    "每次把区间减半，误差上限随之减半；只要端点异号且函数连续，就必收敛。",
    2),
  cTf("numerical", "Newton 法在单根附近通常具有二次收敛。", true,
    "Newton 法",
    "在单根附近，误差满足 e_{n+1}≈(f''/2f')e_n²，所以是二次收敛。",
    3),
  cTf("numerical", "Newton 法对任意初值都收敛。", false,
    "Newton 法",
    "初值离根太远、导数接近 0 或函数振荡时可能发散或跳出定义域。",
    2, null, "", "工程迭代求解需要选合理初值"),
  cTf("numerical", "Simpson 公式对三次多项式精确。", true,
    "数值积分",
    "Simpson 公式的代数精度为 3，因此对次数不超过 3 的多项式积分精确。",
    3),
  cCounter("numerical", "下列哪个方法不需要计算导数？",
    [["a", "二分法"], ["b", "Newton 法"],
      ["c", "牛顿下山法"], ["d", "阻尼 Newton 法"]], "a",
    "求根方法",
    "二分法只用函数值与符号；其余方法都要用导数。",
    2),
  cCounter("numerical", "下列哪个求积公式的代数精度最高？",
    [["a", "Simpson 公式"], ["b", "左矩形公式"],
      ["c", "右矩形公式"], ["d", "梯形公式"]], "a",
    "数值积分",
    "左/右矩形精度为 0，梯形为 1，Simpson 为 3。",
    2),
  cCounter("numerical", "下列哪项会增大线性方程组解的误差敏感性？",
    [["a", "条件数变大"], ["b", "条件数变小"],
      ["c", "增加有效数字"], ["d", "使用更高精度浮点"]], "a",
    "条件数",
    "条件数衡量输入扰动被放大的倍数；条件数越大，解越敏感。",
    3),

  cTf("modeling", "即使检测的灵敏度和特异度都很高，阳性后的患病概率仍可能很低。", true,
    "Bayes 与假阳性",
    "当患病率很低时，大量健康人会产生假阳性；后验概率可能远低于直觉。",
    3, null, "", "医学检测、欺诈检测中的基率谬误"),
  cTf("modeling", "名义利率相同，复利频率越高，实际年利率越高。", true,
    "复利",
    "实际年利率 (1+r/m)^m-1 随 m 增大而增大，连续复利时趋于 e^r-1。",
    2, null, "", "贷款、信用卡与理财产品的真实成本"),
  cTf("modeling", "线性规划若存在有限最优解，则一定可以在可行域顶点取得最优值。", true,
    "线性规划",
    "线性目标函数在有界多面体上的最优值出现在顶点；这是单纯形法的依据。",
    3, null, "", "资源分配、排班与生产计划"),
  cTf("modeling", "指数增长模型适用于资源无限、增长率恒定的场景。", true,
    "指数模型",
    "指数模型假设增长率与当前数量成正比且环境容量无限；资源受限时应改用 Logistic 等模型。",
    2),
  cTf("modeling", "冷却模型 T(t)=T_env+(T0-T_env)e^{-kt} 中，当 k>0 时温度最终趋于环境温度。", true,
    "冷却模型",
    "指数项 e^{-kt}→0，因此 T(t)→T_env。",
    2, null, "", "食品冷却、设备散热"),
  cTf("modeling", "Little 定律 L=λW 中，L 是系统中的平均顾客数，W 是平均停留时间。", true,
    "排队模型",
    "Little 定律：平均队长 = 到达率 × 平均停留时间。",
    2, null, "", "排队、库存与在制品管理"),
  cTf("modeling", "相关不等于因果。", true,
    "数据分析",
    "两个变量同时变化可能由第三个混杂因素导致；因果推断需要实验或因果模型。",
    1, null, "", "A/B 测试、业务指标分析"),
  cTf("modeling", "模型越复杂，预测效果一定越好。", false,
    "模型选择",
    "复杂模型可能过拟合、增加方差；应在偏差与方差之间权衡，并用新数据检验。",
    2),
  cCounter("modeling", "下列哪个场景最适合用指数衰减模型？",
    [["a", "放射性衰变"], ["b", "复利增长"],
      ["c", "无约束人口增长"], ["d", "线性折旧"]], "a",
    "模型选择",
    "放射性衰变速率与当前质量成正比且不断减少，符合指数衰减。",
    2),
  cCounter("modeling", "下列哪个指标最能反映贷款的真实资金成本？",
    [["a", "实际年利率"], ["b", "名义年利率"],
      ["c", "月供金额"], ["d", "贷款总额"]], "a",
    "金融建模",
    "实际年利率把复利频率和费用考虑进去，便于比较不同产品。",
    2, null, "", "房贷、消费贷与信用卡"),
  cCounter("modeling", "数学建模的第一步通常是什么？",
    [["a", "明确问题、假设与变量"], ["b", "直接套公式"],
      ["c", "先写代码"], ["d", "先做实验"]], "a",
    "建模流程",
    "先明确要回答的问题、可接受的假设和变量/单位，后面才有可检验的模型。",
    1),
  cCounter("modeling", "下列哪项属于模型检验？",
    [["a", "用新数据比较预测与观测"], ["b", "增加变量"],
      ["c", "简化模型"], ["d", "撰写论文"]], "a",
    "建模流程",
    "模型检验是用未参与建模的数据评估预测误差与合理性；增加/简化变量属于建模调整。",
    2),
  cCounter("modeling", "下列哪个模型适合描述「增长率先增后减、最终趋于承载上限」的人口？",
    [["a", "Logistic 模型"], ["b", "指数增长模型"],
      ["c", "线性模型"], ["d", "常数模型"]], "a",
    "人口模型",
    "Logistic 模型 dN/dt=rN(1-N/K) 同时包含增长与容量限制，曲线呈 S 形。",
    2),
  cCounter("modeling", "下列哪个指标用于衡量排队系统的服务强度？",
    [["a", "利用率 ρ=λ/μ"], ["b", "平均等待时间"],
      ["c", "队列长度"], ["d", "服务台数量"]], "a",
    "排队模型",
    "ρ=λ/μ 是到达率与服务率的比值；ρ<1 时系统才稳定。",
    2),
);

// ------------------------------------------------------------
// 数学分析（三）/ 高等代数（一、二）补充题（人工校验）
// ------------------------------------------------------------

CONCEPTS.push(
  cTf("analysis", "若 f 在点 P 的偏导数存在，则 f 在 P 连续。", false,
    "多元连续与偏导",
    "偏导只沿坐标轴方向；反例 f(x,y)=xy/(x²+y²)（原点补 0）在原点偏导为 0，"
    + "但沿 y=x 趋近时极限为 1/2，不连续。",
    3,
    ["偏导只保证沿 x 轴、y 轴方向的变化。",
      "找一个沿直线方向极限不同的二元函数。"],
    "", "多元函数的连续性与可微性判断"),
  cTf("analysis", "若 f 在点 P 可微，则 f 在 P 的偏导数存在。", true,
    "全微分",
    "可微的定义要求线性主部存在，沿坐标轴取增量即得两个偏导数存在。",
    2),
  cTf("analysis", "若混合偏导 f_xy 与 f_yx 在点 P 连续，则二者相等。", true,
    "混合偏导",
    "这是混合偏导相等的充分条件（Clairaut/Schwarz 定理）。",
    3,
    ["先回忆混合偏导相等的条件。", "连续性在这里起什么作用？"]),
  cTf("analysis", "f 在矩形闭区域上连续时，二重积分可以化为两个累次积分。", true,
    "重积分",
    "连续函数在矩形区域上满足 Fubini 定理，积分次序可以交换。",
    2),
  cTf("analysis", "Green 公式要求闭曲线取正向，且 P、Q 在闭区域上有连续偏导。", true,
    "Green 公式",
    "正向（逆时针）对应区域在曲线左侧；缺少连续偏导时公式可能不成立。",
    3, null, "", "平面流体的环量与旋度"),
  cCounter("analysis", "下列哪个函数在原点偏导存在但不连续？",
    [["a", "f(x,y)=xy/(x²+y²)（原点补 0）"],
      ["b", "f(x,y)=x²+y²"], ["c", "f(x,y)=x+y"],
      ["d", "f(x,y)=sin(xy)"]], "a",
    "多元连续与偏导",
    "a 在原点两个偏导都为 0，但沿 y=x 极限为 1/2，不连续；其余三个都连续。",
    3),
  cCounter("analysis", "下列哪个是第二类曲线积分？",
    [["a", "∮ P dx + Q dy"], ["b", "∮ f ds"],
      ["c", "∬ f dS"], ["d", "∭ f dV"]], "a",
    "曲线积分",
    "第二类曲线积分带方向，形式为 ∫P dx+Q dy；∮f ds 是第一类曲线积分。",
    2),
  cCounter("analysis", "下列哪个公式把平面闭曲线积分与二重积分联系起来？",
    [["a", "Green 公式"], ["b", "Newton–Leibniz 公式"],
      ["c", "Taylor 公式"], ["d", "Cauchy–Schwarz 不等式"]], "a",
    "Green 公式",
    "Green 公式：∮_∂D P dx+Q dy = ∬_D (Q_x-P_y) dA。",
    2),
  cCounter("analysis", "下列哪个级数收敛？",
    [["a", "∑ 1/n²"], ["b", "∑ 1/n"],
      ["c", "∑ 1/√n"], ["d", "∑ n"]], "a",
    "级数",
    "∑1/n² 是 p=2>1 的 p 级数，收敛；∑1/n 与 ∑1/√n 发散，∑n 通项不趋于 0。",
    2, null, "", "数值逼近与误差估计"),
  cCounter("analysis", "下列哪个反常积分收敛？",
    [["a", "∫_1^∞ 1/x² dx"], ["b", "∫_1^∞ 1/x dx"],
      ["c", "∫_0^1 1/x dx"], ["d", "∫_0^∞ 1 dx"]], "a",
    "反常积分",
    "∫_1^∞ x^{-2} dx = 1 收敛；1/x 与 1 在无穷区间发散，1/x 在 0 附近也发散。",
    2),
  cCounter("analysis", "下列哪个函数在 [-1,1] 上黎曼可积但不连续？",
    [["a", "阶跃函数"], ["b", "x²"],
      ["c", "sin x"], ["d", "e^x"]], "a",
    "黎曼积分",
    "阶跃函数只有有限个跳变点，仍然黎曼可积，但在跳变点不连续。",
    2),
  cTf("analysis", "若连续函数列在区间上一致收敛，则极限函数连续。", true,
    "级数",
    "一致收敛保证极限与连续可以交换：对任意 ε，先取足够大的 n 使 |f_n-f| 一致小，"
    + "再用 f_n 的连续性控制 f 的增量。",
    3,
    ["一致收敛比逐点收敛强在哪里？", "尝试把 |f(x)-f(x0)| 拆成三项。"],
    "", "函数项级数、逼近与数值分析"),
  cCounter("analysis", "下列哪个级数条件收敛？",
    [["a", "∑ (-1)^n/n"], ["b", "∑ 1/n²"],
      ["c", "∑ 1/n"], ["d", "∑ (-1)^n"]], "a",
    "级数",
    "∑(-1)^n/n 收敛（Leibniz），但取绝对值后是调和级数，发散，所以条件收敛。",
    3),

  cTf("algebra", "若 f(a)=f'(a)=0，则 a 是多项式 f 的重根（至少二重）。", true,
    "多项式",
    "在特征 0 的域上，a 是 k 重根当且仅当 f(a)=f'(a)=…=f^{(k-1)}(a)=0。",
    2),
  cTf("algebra", "两个多项式的最大公因式在相差非零常数倍意义下唯一。", true,
    "多项式",
    "最大公因式不唯一，但首一化后唯一；这是多项式环是欧几里得整环的体现。",
    2),
  cTf("algebra", "有理系数多项式若有有理根 p/q（既约），则 p 整除常数项，q 整除首项系数。", true,
    "多项式",
    "这是有理根定理；把它代入并比较整除关系即可证明。",
    3,
    ["先把根写成既约分数 p/q。", "比较首项与常数项的整除关系。"],
    "", "多项式求根与因式分解"),
  cCounter("algebra", "下列哪个多项式在 Q 上不可约？",
    [["a", "x²-2"], ["b", "x²-1"],
      ["c", "x²+2x+1"], ["d", "x²-4"]], "a",
    "多项式",
    "x²-2 在 Q 上无有理根，因此不可约；其余三个都能分解。",
    2),
  cCounter("algebra", "下列哪个是 x³-1 的因式？",
    [["a", "x-1"], ["b", "x+1"],
      ["c", "x-2"], ["d", "x²+1"]], "a",
    "多项式",
    "x³-1=(x-1)(x²+x+1)，所以 x-1 是因式。",
    1),

  cTf("algebra", "线性变换在不同基下的矩阵是相似的。", true,
    "线性变换",
    "换基矩阵 P 满足 B=P^{-1}AP，这正是相似的定义。",
    2, null, "", "坐标变换、机器人姿态与量子力学表象"),
  cTf("algebra", "相似矩阵有相同的特征值（计重数）。", true,
    "线性变换",
    "相似矩阵有相同的特征多项式，因此特征值及重数相同。",
    2),
  cTf("algebra", "实二次型一定可以通过正交变换化为标准形。", true,
    "二次型",
    "实对称矩阵可正交对角化，因此二次型在正交变换下化为 λ1y1²+…+λnyn²。",
    3),
  cTf("algebra", "二次型正定的充要条件是所有顺序主子式都大于 0。", true,
    "二次型",
    "Sylvester 判据：实对称矩阵正定 ⇔ 所有顺序主子式为正。",
    3,
    ["先写出二次型的对称矩阵。", "回忆 Sylvester 正定判据。"],
    "", "最优化中的凸性与稳定性"),
  cTf("algebra", "每个复矩阵都相似于一个 Jordan 标准形。", true,
    "Jordan 标准形",
    "代数闭域上，线性变换可以分解为广义特征空间，并在每个空间上取 Jordan 块。",
    4),
  cCounter("algebra", "下列哪个二次型是正定的？",
    [["a", "x²+y²"], ["b", "x²-y²"],
      ["c", "xy"], ["d", "-x²-y²"]], "a",
    "二次型",
    "x²+y² 的矩阵是单位阵，顺序主子式都为正；其余分别不定、不定、负定。",
    2),
  cCounter("algebra", "下列哪组矩阵相似？",
    [["a", "[[1,1],[0,2]] 与 diag(1,2)"],
      ["b", "[[1,1],[0,1]] 与 I"],
      ["c", "diag(1,2) 与 diag(1,3)"],
      ["d", "[[0,1],[0,0]] 与零矩阵"]], "a",
    "线性变换",
    "a 中矩阵有互异特征值 1、2，可对角化，因此相似于 diag(1,2)；"
    + "b、d 的 Jordan 结构不同，c 的特征值不同。",
    3),
);

// ------------------------------------------------------------
// 计算题生成器（答案由代码算出，测试会用独立算法复算）
// ------------------------------------------------------------

export function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

export function phi(n: number): number {
  let out = n;
  let m = n;
  let p = 2;
  while (p * p <= m) {
    if (m % p === 0) {
      while (m % p === 0) m = Math.floor(m / p);
      out -= Math.floor(out / p);
    }
    p += 1;
  }
  if (m > 1) out -= Math.floor(out / m);
  return out;
}

export function divisorCount(n: number): number {
  let count = 0;
  let p = 1;
  while (p * p <= n) {
    if (n % p === 0) count += p * p === n ? 1 : 2;
    p += 1;
  }
  return count;
}

function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1n;
}

/** Python Fraction 的最小等价实现：精确有理数，避免浮点比较误差。 */
class Frac {
  readonly n: bigint;
  readonly d: bigint;

  constructor(n: bigint, d: bigint = 1n) {
    let nn = n;
    let dd = d;
    if (dd < 0n) {
      nn = -nn;
      dd = -dd;
    }
    const g = gcdBig(nn, dd);
    this.n = nn / g;
    this.d = dd / g;
  }

  isZero(): boolean {
    return this.n === 0n;
  }

  sub(o: Frac): Frac {
    return new Frac(this.n * o.d - o.n * this.d, this.d * o.d);
  }

  div(o: Frac): Frac {
    return new Frac(this.n * o.d, this.d * o.n);
  }

  mul(o: Frac): Frac {
    return new Frac(this.n * o.n, this.d * o.d);
  }
}

export function rank(matrix: number[][]): number {
  const m = matrix.map((row) => row.map((x) => new Frac(BigInt(x))));
  const rows = m.length;
  const cols = rows ? (m[0] as Frac[]).length : 0;
  let r = 0;
  for (let c = 0; c < cols; c += 1) {
    let pivot = -1;
    for (let i = r; i < rows; i += 1) {
      if (!(m[i] as Frac[])[c].isZero()) {
        pivot = i;
        break;
      }
    }
    if (pivot < 0) continue;
    const tmp = m[r] as Frac[];
    m[r] = m[pivot] as Frac[];
    m[pivot] = tmp;
    const pv = (m[r] as Frac[])[c];
    m[r] = (m[r] as Frac[]).map((x) => x.div(pv));
    for (let i = 0; i < rows; i += 1) {
      if (i === r) continue;
      const f = (m[i] as Frac[])[c];
      if (f.isZero()) continue;
      m[i] = (m[i] as Frac[]).map((x, j) => x.sub(f.mul((m[r] as Frac[])[j])));
    }
    r += 1;
    if (r === rows) break;
  }
  return r;
}

function factorial(n: number): number {
  let out = 1;
  for (let i = 2; i <= n; i += 1) out *= i;
  return out;
}

function comb(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let out = 1;
  for (let i = 1; i <= k; i += 1) out = (out * (n - k + i)) / i;
  return Math.round(out);
}

function perm(n: number, k: number): number {
  let out = 1;
  for (let i = 0; i < k; i += 1) out *= n - i;
  return out;
}

function isqrt(n: number): number {
  let r = Math.floor(Math.sqrt(n));
  while ((r + 1) * (r + 1) <= n) r += 1;
  while (r * r > n) r -= 1;
  return r;
}

function modPow(a: number, b: number, m: number): number {
  let out = 1 % m;
  let base = a % m;
  let e = b;
  while (e > 0) {
    if (e % 2 === 1) out = (out * base) % m;
    base = (base * base) % m;
    e = Math.floor(e / 2);
  }
  return out;
}

function modInverse(a: number, m: number): number {
  let oldR = a;
  let r = m;
  let oldS = 1;
  let s = 0;
  while (r !== 0) {
    const q = Math.floor(oldR / r);
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  return ((oldS % m) + m) % m;
}

/** Python "%g" 的近似实现（用于提示文案里的乘积）。 */
function pyG(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toPrecision(6)));
}

function intAnswer(
  value: number, prompt: string, explain: string, skill: string, difficulty: number,
  hints: string[] | null = null, steps: string[] | null = null,
  examTip = "", scene = "",
): Dict {
  const q: Dict = {
    kind: "calc", prompt, answer: value,
    explain, skill, difficulty,
    unit: "", ai_hint: explain,
  };
  if (hints) q["hints"] = hints;
  if (steps) q["steps"] = steps;
  if (examTip) q["exam_tip"] = examTip;
  if (scene) q["scene"] = scene;
  return q;
}

function floatAnswer(
  value: number, prompt: string, explain: string, skill: string, difficulty: number,
  unit = "", hints: string[] | null = null, steps: string[] | null = null,
  examTip = "", scene = "",
): Dict {
  const q: Dict = {
    kind: "calc", prompt, answer: Number(value),
    explain, skill, difficulty,
    unit, ai_hint: explain,
  };
  if (hints) q["hints"] = hints;
  if (steps) q["steps"] = steps;
  if (examTip) q["exam_tip"] = examTip;
  if (scene) q["scene"] = scene;
  return q;
}

function calcNumber(rng: RNG, level: number): Dict {
  const pick = rng.choice(["gcd", "phi", "inv", "powmod", "divisors", "crt", "legendre"]);
  if (pick === "gcd") {
    const a = rng.randint(40, 200) * (3 + level);
    const b = rng.randint(40, 200) * (3 + level);
    const g = gcd(a, b);
    return intAnswer(g, `gcd(${a}, ${b}) = ?`,
      `用辗转相除法：反复用余数替换较大数，最后的非零余数就是 ${g}。`,
      "最大公因数", Math.min(5, 1 + Math.floor(level / 2)));
  }
  if (pick === "phi") {
    const n = rng.choice([36, 48, 60, 72, 84, 96, 100, 108, 120, 144, 150, 180]);
    const val = phi(n);
    return intAnswer(val, `φ(${n}) = ?`,
      `φ(n)=n·∏(1-1/p)，把 ${n} 分解后逐项相减，得到 ${val}。`,
      "欧拉函数", Math.min(5, 2 + Math.floor(level / 2)));
  }
  if (pick === "inv") {
    const m = rng.choice([7, 11, 13, 17, 19, 23, 29, 31]);
    const cands: number[] = [];
    for (let x = 2; x < m; x += 1) if (gcd(x, m) === 1) cands.push(x);
    const a = rng.choice(cands);
    const val = modInverse(a, m);
    return intAnswer(val, `${a} 在模 ${m} 下的逆元是？`,
      `用扩展欧几里得求 ax+${m}y=1，x 取模 ${m} 即得 ${val}。`,
      "模逆", Math.min(5, 2 + Math.floor(level / 2)));
  }
  if (pick === "powmod") {
    const a = rng.randint(2, 9);
    const b = rng.randint(5, 12);
    const m = rng.choice([7, 11, 13, 17, 19, 23]);
    const val = modPow(a, b, m);
    return intAnswer(val, `${a}^${b} mod ${m} = ?`,
      `用快速幂逐次平方取模，结果是 ${val}。`,
      "模幂", Math.min(5, 2 + Math.floor(level / 2)));
  }
  if (pick === "divisors") {
    const n = rng.randint(60, 240);
    const val = divisorCount(n);
    return intAnswer(val, `${n} 的正因数个数是？`,
      `分解质因数后把各指数加 1 相乘，得到 ${val}。`,
      "因数个数", Math.min(5, 1 + Math.floor(level / 2)));
  }
  if (pick === "crt") {
    const mods = [3, 4, 5, 7, 8, 9, 11];
    const m = rng.choice(mods);
    const n = rng.choice(mods.filter((x) => gcd(x, m) === 1 && x !== m));
    const a = rng.randint(0, m - 1);
    const b = rng.randint(0, n - 1);
    let val = 0;
    for (let x = 0; x < m * n; x += 1) {
      if (x % m === a && x % n === b) {
        val = x;
        break;
      }
    }
    return intAnswer(val,
      `解同余方程组：x≡${a} (mod ${m})，x≡${b} (mod ${n})，求最小非负解。`,
      `中国剩余定理：在 0..${m * n - 1} 内找同时满足两式的最小解，得到 ${val}。`,
      "中国剩余定理", Math.min(5, 2 + Math.floor(level / 2)));
  }
  const p = rng.choice([5, 7, 11, 13, 17, 19]);
  const a = rng.randint(1, p - 1);
  const e = modPow(a, Math.floor((p - 1) / 2), p);
  const val = e === 0 ? 0 : (e === 1 ? 1 : -1);
  return intAnswer(val, `勒让德符号 (${a}/${p}) = ?（1 / -1 / 0）`,
    `用欧拉判别法：计算 a^((p-1)/2) mod p，得到 ${val}。`,
    "二次剩余", Math.min(5, 3 + Math.floor(level / 2)));
}

function calcAlgebra(rng: RNG, level: number, picks: string[] | null = null): Dict {
  const pick = rng.choice(picks ?? ["det2", "det3", "rank", "eigen", "trace", "solve", "nullity"]);
  if (pick === "det2") {
    const [a, b, c, d] = [rng.randint(-9, 9), rng.randint(-9, 9), rng.randint(-9, 9), rng.randint(-9, 9)];
    const val = a * d - b * c;
    return intAnswer(val, `det([[${a},${b}],[${c},${d}]]) = ?`,
      `二阶行列式等于主对角线乘积减去副对角线乘积：${val}。`,
      "行列式", Math.min(5, 1 + Math.floor(level / 2)));
  }
  if (pick === "det3") {
    const m = [
      [rng.randint(-5, 5), rng.randint(-5, 5), rng.randint(-5, 5)],
      [rng.randint(-5, 5), rng.randint(-5, 5), rng.randint(-5, 5)],
      [rng.randint(-5, 5), rng.randint(-5, 5), rng.randint(-5, 5)],
    ];
    const val = (m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
      - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
      + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]));
    return intAnswer(val, `det(${matrixText(m)}) = ?`,
      `按第一行展开，三项代数余子式相加，得到 ${val}。`,
      "行列式", Math.min(5, 2 + Math.floor(level / 2)));
  }
  if (pick === "rank") {
    const m = [
      [rng.randint(-4, 4), rng.randint(-4, 4), rng.randint(-4, 4)],
      [rng.randint(-4, 4), rng.randint(-4, 4), rng.randint(-4, 4)],
      [rng.randint(-4, 4), rng.randint(-4, 4), rng.randint(-4, 4)],
    ];
    const val = rank(m);
    return intAnswer(val, `矩阵 ${matrixText(m)} 的秩是？`,
      `做初等行变换化为阶梯形，非零行数就是秩：${val}。`,
      "矩阵的秩", Math.min(5, 2 + Math.floor(level / 2)));
  }
  if (pick === "eigen") {
    for (let i = 0; i < 200; i += 1) {
      const a = rng.randint(-6, 6);
      const b = rng.randint(-6, 6);
      const c = rng.randint(-6, 6);
      const d = rng.randint(-6, 6);
      const disc = (a + d) ** 2 - 4 * (a * d - b * c);
      if (disc < 0) continue;
      const s = isqrt(disc);
      if (s * s !== disc) continue;
      const l1 = (a + d - s) / 2;
      const l2 = (a + d + s) / 2;
      if (Math.abs(l1 - l2) < 1e-9) continue;
      const val = Math.min(l1, l2);
      return floatAnswer(val, `矩阵 [[${a},${b}],[${c},${d}]] 的较小特征值是？`,
        `解特征方程 λ²-tr(A)λ+det(A)=0，较小根为 ${fmt(val)}。`,
        "特征值", Math.min(5, 3 + Math.floor(level / 2)));
    }
    return intAnswer(1, "矩阵 [[2,0],[0,1]] 的较小特征值是？",
      "对角矩阵的特征值就是对角元。", "特征值", 2);
  }
  if (pick === "trace") {
    const m = [
      [rng.randint(-9, 9), rng.randint(-9, 9), rng.randint(-9, 9)],
      [rng.randint(-9, 9), rng.randint(-9, 9), rng.randint(-9, 9)],
      [rng.randint(-9, 9), rng.randint(-9, 9), rng.randint(-9, 9)],
    ];
    const val = m[0][0] + m[1][1] + m[2][2];
    return intAnswer(val, `矩阵 ${matrixText(m)} 的迹是？`,
      `迹等于主对角线元素之和：${val}。`, "矩阵的迹", 1);
  }
  if (pick === "solve") {
    const x = rng.randint(-9, 9);
    const y = rng.randint(-9, 9);
    let a = 0;
    let b = 0;
    let c = 0;
    let d = 0;
    for (;;) {
      a = rng.randint(-5, 5);
      b = rng.randint(-5, 5);
      c = rng.randint(-5, 5);
      d = rng.randint(-5, 5);
      if (a * d - b * c !== 0) break;
    }
    const e = a * x + b * y;
    const f = c * x + d * y;
    return intAnswer(x,
      `解方程组：${a}x+${b}y=${e}，${c}x+${d}y=${f}，求 x。`,
      `用消元法或克拉默法则，解得 x=${x}。`,
      "线性方程组", Math.min(5, 2 + Math.floor(level / 2)));
  }
  const m = [
    [rng.randint(-4, 4), rng.randint(-4, 4), rng.randint(-4, 4)],
    [rng.randint(-4, 4), rng.randint(-4, 4), rng.randint(-4, 4)],
    [rng.randint(-4, 4), rng.randint(-4, 4), rng.randint(-4, 4)],
  ];
  const val = 3 - rank(m);
  return intAnswer(val, `矩阵 ${matrixText(m)} 的零度（nullity）是？`,
    `零度 = 未知数个数 - 秩 = 3 - ${3 - val} = ${val}。`,
    "零空间", Math.min(5, 3 + Math.floor(level / 2)));
}

function term(coef: number, body: string): string {
  if (!body) return signedInt(coef);
  if (coef === 1) return `+${body}`;
  if (coef === -1) return `-${body}`;
  return `${signedInt(coef)}${body}`;
}

function polyExpr(terms: Array<[number, string]>): string {
  const text = terms.filter(([c]) => c).map(([c, b]) => term(c, b)).join("");
  return text.replace(/^\+/, "") || "0";
}

function calcAnalysis(rng: RNG, _level: number, picks: string[] | null = null): Dict {
  const pick = rng.choice(picks ?? ["sinx", "poly", "deriv", "intpow", "intexp", "geom", "taylor"]);
  if (pick === "sinx") {
    const a = rng.randint(2, 9);
    return intAnswer(a, `lim(x→0) sin(${a}x)/x = ?`,
      `利用 sin(ax)/x = a·sin(ax)/(ax) → a，所以是 ${a}。`,
      "极限", 2);
  }
  if (pick === "poly") {
    const a = rng.randint(1, 9);
    const d = rng.randint(1, 9);
    const b = rng.randint(-5, 5);
    const c = rng.randint(-5, 5);
    const num = polyExpr([[a, "x²"], [b, "x"], [c, ""]]);
    const den = polyExpr([[d, "x²"], [b, "x"], [c, ""]]);
    return floatAnswer(
      a / d,
      `lim(x→∞) (${num})/(${den}) = ?`,
      `最高次项系数之比：${a}/${d} = ${fmt(a / d)}。`,
      "极限", 2);
  }
  if (pick === "deriv") {
    const n = rng.randint(2, 6);
    const a = rng.randint(-3, 3);
    const val = n * (a ** (n - 1));
    const expr = n === 2 ? "2x" : `${n}x^${n - 1}`;
    return intAnswer(val, `f(x)=x^${n}，f'(${a}) = ?`,
      `f'(x)=${expr}，代入 x=${a} 得 ${val}。`,
      "导数", 2);
  }
  if (pick === "intpow") {
    const n = rng.randint(1, 6);
    const val = 1 / (n + 1);
    return floatAnswer(val, `∫₀¹ x^${n} dx = ?`,
      `幂函数积分：x^(${n + 1})/(${n + 1}) 在 0 到 1 上取值，得 ${fmt(val)}。`,
      "定积分", 2);
  }
  if (pick === "intexp") {
    const a = rng.randint(1, 4);
    const val = (Math.E ** a - 1) / a;
    const inner = a === 1 ? "x" : `${a}x`;
    return floatAnswer(
      val, `∫₀¹ e^(${inner}) dx = ?（保留 4 位小数）`,
      `原函数是 e^(${inner})/${a}，代入上下限得 ${fmt(val)}。`,
      "定积分", 3);
  }
  if (pick === "geom") {
    const r = rng.choice([[1, 2], [1, 3], [2, 3], [1, 4]]);
    const val = 1 / (1 - r[0] / r[1]);
    return floatAnswer(val, `∑(n=0→∞) (${r[0]}/${r[1]})^n = ?`,
      `等比级数求和：1/(1-r) = ${fmt(val)}。`,
      "级数", 2);
  }
  const k = rng.randint(2, 6);
  const val = 1 / factorial(k);
  return floatAnswer(val, `e^x 的泰勒展开中，x^${k} 的系数是？`,
    `e^x=∑x^n/n!，所以 x^${k} 的系数是 1/${k}! = ${fmt(val)}。`,
    "泰勒展开", 3);
}

function calcAbstract(rng: RNG, level: number): Dict {
  const pick = rng.choice(["order", "subgroups", "kernel", "sn", "order2"]);
  if (pick === "order") {
    const n = rng.randint(6, 20);
    const a = rng.randint(0, n - 1);
    const val = a ? Math.floor(n / gcd(n, a)) : 1;
    return intAnswer(val, `在 Z_${n} 中，元素 ${a} 的阶是？`,
      `阶 = n/gcd(n,a) = ${n}/${gcd(n, a)} = ${val}。`,
      "元素阶", Math.min(5, 2 + Math.floor(level / 2)));
  }
  if (pick === "subgroups") {
    const n = rng.randint(12, 60);
    const val = divisorCount(n);
    return intAnswer(val, `Z_${n} 有多少个子群？`,
      `循环群的子群与 n 的正因数一一对应，${n} 有 ${val} 个因数。`,
      "子群", Math.min(5, 2 + Math.floor(level / 2)));
  }
  if (pick === "kernel") {
    const n = rng.randint(6, 24);
    const m = rng.randint(4, 18);
    const val = gcd(n, m);
    return intAnswer(val, `同态 Z_${n} → Z_${m}（取模）的核有多少个元素？`,
      `核的大小等于 gcd(${n},${m})=${val}。`,
      "同态核", Math.min(5, 3 + Math.floor(level / 2)));
  }
  if (pick === "sn") {
    const n = rng.randint(3, 6);
    const val = factorial(n);
    return intAnswer(val, `对称群 S_${n} 的阶是？`,
      `|S_n|=n!，所以 |S_${n}|=${n}! = ${val}。`,
      "对称群", 1);
  }
  const k = rng.randint(2, 4);
  const val = 2 ** k - 1;
  return intAnswer(val, `Z_2^${k} 中阶为 2 的元素有多少个？`,
    `除零元外每个元素的阶都是 2，共 2^${k}-1=${val} 个。`,
    "初等交换群", Math.min(5, 3 + Math.floor(level / 2)));
}

/** 辐角主值（度）。 */
export function argDegrees(a: number, b: number): number {
  const table: Record<string, number> = {
    "1,1": 45, "1,-1": -45, "-1,1": 135, "-1,-1": -135,
    "1,0": 0, "0,1": 90, "-1,0": 180, "0,-1": -90,
  };
  return table[`${a},${b}`] as number;
}

function vec(v: number[]): string {
  return `(${v.join(", ")})`;
}

/** 对齐 Python str(list[list[int]])，保留逗号后的空格。 */
function matrixText(m: number[][]): string {
  return `[${m.map((row) => `[${row.join(", ")}]`).join(", ")}]`;
}

function rootFactor(r: number): string {
  return `(r${signedInt(-r)})`;
}

/** max px+qy，约束 x,y>=0、x<=A、y<=B、x+y<=S；返回 [最优点, 最优值]。 */
export function lpMax(
  aCap: number, bCap: number, sCap: number, p: number, q: number,
): [[number, number], number] {
  const cand: Array<[number, number]> = [[0, 0], [aCap, 0], [0, bCap], [aCap, bCap]];
  for (const x of [0, aCap]) {
    const y = sCap - x;
    if (y >= 0 && y <= bCap) cand.push([x, y]);
  }
  for (const y of [0, bCap]) {
    const x = sCap - y;
    if (x >= 0 && x <= aCap) cand.push([x, y]);
  }
  let best: [[number, number], number] | null = null;
  for (const [x, y] of cand) {
    if (x < 0 || y < 0 || x > aCap || y > bCap || x + y > sCap) continue;
    const val = p * x + q * y;
    if (best === null || val > best[1]) best = [[x, y], val];
  }
  return best as [[number, number], number];
}

// ------------------------------------------------------------
// 新增课程的计算题生成器
// ------------------------------------------------------------

function calcProbability(rng: RNG, level: number): Dict {
  const pick = rng.choice(["bayes", "binomial", "expect", "normalz"]);
  if (pick === "bayes") {
    const prev = rng.choice([0.01, 0.02, 0.05, 0.1]);
    const sens = rng.choice([0.9, 0.95, 0.98, 0.99]);
    const spec = rng.choice([0.9, 0.95, 0.98, 0.99]);
    const fpr = 1 - spec;
    const post = (prev * sens) / (prev * sens + (1 - prev) * fpr);
    return floatAnswer(
      roundTo(post, 6),
      `某病患病率 ${(prev * 100).toFixed(0)}%，检测灵敏度 ${(sens * 100).toFixed(0)}%，`
      + `特异度 ${(spec * 100).toFixed(0)}%。`
      + "某人检测阳性，实际患病的概率约为？",
      "Bayes 公式：P(病|阳)=P(阳|病)P(病)/P(阳)；"
      + `分母 = ${prev.toFixed(4)}×${sens.toFixed(2)} + ${(1 - prev).toFixed(4)}×${fpr.toFixed(2)}，`
      + `得到 ${post.toFixed(4)}。`,
      "条件概率与 Bayes", Math.min(5, 3 + Math.floor(level / 2)),
      "",
      ["先写 P(病|阳)=P(阳|病)P(病)/P(阳)。",
        "分母用全概率：患病且阳性 + 健康但假阳性。"],
      [`先算患病且阳性的概率：${prev.toFixed(4)}×${sens.toFixed(2)}=${(prev * sens).toFixed(4)}。`,
        `再算健康但阳性的概率：${(1 - prev).toFixed(4)}×${fpr.toFixed(2)}=${((1 - prev) * fpr).toFixed(4)}。`,
        `两者相除得到后验概率 ${post.toFixed(4)}。`],
      "先分清 P(阳|病) 与 P(病|阳)，不要把条件方向写反。",
      "医学检测、欺诈检测中的基率谬误");
  }
  if (pick === "binomial") {
    const n = rng.randint(5, 12);
    const p = rng.choice([0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]);
    const k = rng.randint(0, n);
    const c = comb(n, k);
    const val = c * (p ** k) * ((1 - p) ** (n - k));
    return floatAnswer(
      roundTo(val, 6),
      `X~B(${n}, ${p.toFixed(1)})，P(X=${k}) = ?`,
      "二项分布：P(X=k)=C(n,k)p^k(1-p)^(n-k)，"
      + `C(${n},${k})=${c}，代入得 ${val.toFixed(6)}。`,
      "二项分布", Math.min(5, 2 + Math.floor(level / 2)),
      "",
      ["二项分布要选 k 次成功、n-k 次失败。",
        "别漏掉组合数 C(n,k)。"],
      [`组合数 C(${n},${k})=${c}。`,
        `成功概率 ${p.toFixed(1)}^${k}，失败概率 ${(1 - p).toFixed(1)}^${n - k}。`,
        `三者相乘得 ${val.toFixed(6)}。`],
      "", "抽检、投票、重复实验中的成功次数");
  }
  if (pick === "expect") {
    const vals = rng.sample(rangeList(-3, 8), 3);
    const probs = rng.choice([[0.2, 0.3, 0.5], [0.1, 0.3, 0.6], [0.25, 0.35, 0.4]]).slice();
    rng.shuffle(probs);
    let val = 0;
    for (let i = 0; i < vals.length; i += 1) val += (vals[i] as number) * (probs[i] as number);
    const table = vals.map((v, i) => `${v}: ${(probs[i] as number).toFixed(2)}`).join("，");
    return floatAnswer(
      roundTo(val, 6),
      `离散随机变量 X 的分布为 ${table}。E(X) = ?`,
      "E(X)=Σ x·P(X=x)="
      + `${vals.map((v, i) => `${v}×${(probs[i] as number).toFixed(2)}`).join(" + ")}=${val.toFixed(4)}。`,
      "数学期望", Math.min(5, 2 + Math.floor(level / 2)),
      "",
      ["期望是「取值 × 概率」再求和。",
        "概率之和应为 1，先检查分布表。"],
      [`逐项算 x·P(X=x)：${vals.map((v, i) => `${v}×${(probs[i] as number).toFixed(2)}=${pyG(v * (probs[i] as number))}`).join("，")}。`,
        `把所有项相加得到 ${val.toFixed(4)}。`],
      "", "保险赔付、抽奖与风险决策的期望收益");
  }
  const mu = rng.randint(50, 100);
  const sigma = rng.choice([2, 4, 5, 10]);
  const k = rng.choice([-2, -1, 1, 2]);
  const x = mu + k * sigma;
  return intAnswer(
    k,
    `X~N(${mu}, ${sigma}²)，求 x=${x} 标准化后的 z 值（z=(x-μ)/σ）。`,
    `z=(${x}-${mu})/${sigma}=${k}。`,
    "正态分布标准化", Math.min(5, 2 + Math.floor(level / 2)),
    ["标准化公式 z=(x-μ)/σ。", "σ 是标准差，不是方差。"],
    [`先算偏差 x-μ=${x - mu}。`,
      `再除以标准差 ${sigma}，得到 z=${k}。`],
    "先确认题目给的是方差还是标准差；标准化只除标准差。",
    "质量控制、考试成绩与测量误差");
}

function calcStatistics(rng: RNG, level: number): Dict {
  const pick = rng.choice(["mean", "var", "mle", "ci"]);
  if (pick === "mean" || pick === "var") {
    const data = [rng.randint(1, 20), rng.randint(1, 20), rng.randint(1, 20), rng.randint(1, 20), rng.randint(1, 20)];
    const sum = data.reduce((a, b) => a + b, 0);
    const mean = sum / data.length;
    const text = data.join("，");
    if (pick === "mean") {
      return floatAnswer(
        roundTo(mean, 6), `样本数据：${text}。样本均值是多少？`,
        `均值 = (${data.join("+")})/5 = ${mean.toFixed(4)}。`,
        "样本均值", Math.min(5, 1 + Math.floor(level / 2)),
        "",
        ["把所有观测值相加，再除以样本量。", "样本量是 5。"],
        [`求和：${data.join("+")}=${sum}。`,
          `除以 5 得 ${mean.toFixed(4)}。`],
        "", "用样本平均收入、平均分估计总体水平");
    }
    const ss = data.reduce((a, x) => a + (x - mean) ** 2, 0);
    const variance = ss / (data.length - 1);
    return floatAnswer(
      roundTo(variance, 6), `样本数据：${text}。无偏样本方差 S² 是多少？`,
      `S²=Σ(xi-x̄)²/(n-1)，先算均值 ${mean.toFixed(4)}，再除以 4 得 ${variance.toFixed(4)}。`,
      "无偏样本方差", Math.min(5, 2 + Math.floor(level / 2)),
      "",
      ["无偏样本方差的分母是 n-1。", "先求均值，再算偏差平方和。"],
      [`样本均值 x̄=${mean.toFixed(4)}。`,
        `偏差平方和 = ${ss.toFixed(4)}。`,
        `除以 n-1=4 得 ${variance.toFixed(4)}。`],
      "看到「无偏样本方差」就用 n-1；总体方差才用 n。",
      "质量控制中的过程波动估计");
  }
  if (pick === "mle") {
    const n = rng.randint(10, 50);
    const k = rng.randint(0, n);
    const p = k / n;
    return floatAnswer(
      roundTo(p, 6),
      `${n} 次独立伯努利试验中成功 ${k} 次。成功概率 p 的极大似然估计是？`,
      `伯努利分布的 MLE 就是成功频率：p̂=${k}/${n}=${p.toFixed(4)}。`,
      "极大似然估计", Math.min(5, 2 + Math.floor(level / 2)),
      "",
      ["写出似然函数 L(p)=p^k(1-p)^(n-k)。", "对 log L 求导并令其为 0。"],
      ["对数似然 ln L=k ln p+(n-k)ln(1-p)。",
        "求导得 k/p-(n-k)/(1-p)=0。",
        `解得 p̂=k/n=${p.toFixed(4)}。`],
      "伯努利/二项模型的 MLE 就是样本成功率；先写似然再求导。",
      "点击率、转化率与良品率的估计");
  }
  const sigma = rng.choice([2, 4, 5, 10]);
  const n = rng.choice([16, 25, 36, 49, 64, 100]);
  const half = (1.96 * sigma) / Math.sqrt(n);
  return floatAnswer(
    roundTo(half, 6),
    `已知总体标准差 σ=${sigma}，样本量 n=${n}。总体均值的 95% 置信区间半宽约为？`,
    `半宽 = 1.96·σ/√n = 1.96×${sigma}/√${n} = ${half.toFixed(4)}。`,
    "置信区间", Math.min(5, 3 + Math.floor(level / 2)),
    "",
    ["95% 正态区间用临界值 1.96。", "标准误是 σ/√n，不是 σ/n。"],
    [`标准误 = ${sigma}/√${n} = ${(sigma / Math.sqrt(n)).toFixed(4)}。`,
      `乘以 1.96 得半宽 ${half.toFixed(4)}。`],
    "区间估计先写标准误；95% 用 1.96，99% 用 2.576。",
    "A/B 测试与民意调查的误差范围");
}

function calcOde(rng: RNG, level: number): Dict {
  const pick = rng.choice(["growth", "linear", "roots", "equilibrium"]);
  if (pick === "growth") {
    const k = rng.choice([0.1, 0.2, 0.3, -0.1, -0.2]);
    const y0 = rng.randint(1, 10);
    const t = rng.randint(1, 5);
    const val = y0 * Math.exp(k * t);
    return floatAnswer(
      roundTo(val, 6),
      `解初值问题 y'=${k.toFixed(1)}y，y(0)=${y0}，求 y(${t})（保留 4 位小数）。`,
      `可分离方程的解为 y=y0·e^{kt}=${y0}·e^{${k.toFixed(1)}×${t}}=${val.toFixed(4)}。`,
      "可分离方程", Math.min(5, 2 + Math.floor(level / 2)),
      "",
      ["把 y'=ky 分离为 dy/y=k dt。", "两边积分后代入初值定常数。"],
      ["分离变量并积分：ln|y|=kt+C。",
        `由 y(0)=${y0} 得 C=ln ${y0}。`,
        `所以 y(${t})=${val.toFixed(4)}。`],
      "", "人口增长、复利、药物代谢与放射性衰变");
  }
  if (pick === "linear") {
    const a = rng.choice([0.5, 1, 2, 3]);
    const r = rng.randint(1, 10);
    const b = a * r;
    const y0 = rng.randint(0, 10);
    const t = rng.randint(1, 4);
    const val = r + (y0 - r) * Math.exp(-a * t);
    return floatAnswer(
      roundTo(val, 6),
      `解初值问题 y'+${a.toFixed(1)}y=${b.toFixed(1)}，y(0)=${y0}，求 y(${t})（保留 4 位小数）。`,
      `平衡解为 b/a=${r.toFixed(1)}，解为 y=${r.toFixed(1)}+(${y0}-${r.toFixed(1)})e^{-${a.toFixed(1)}t}，代入得 ${val.toFixed(4)}。`,
      "一阶线性方程", Math.min(5, 3 + Math.floor(level / 2)),
      "",
      ["先求平衡解 y=b/a。", "解的形式是平衡解 + 初值偏差的指数衰减。"],
      [`平衡解 y*=b/a=${r.toFixed(1)}。`,
        "通解 y=y*+(y0-y*)e^{-at}。",
        `代入 t=${t} 得 ${val.toFixed(4)}。`],
      "", "冷却、RC 电路与一阶惯性系统");
  }
  if (pick === "roots") {
    const r1 = rng.randint(-4, 4);
    let r2 = rng.randint(-4, 4);
    while (r2 === r1) r2 = rng.randint(-4, 4);
    const b = -(r1 + r2);
    const c = r1 * r2;
    const small = Math.min(r1, r2);
    let eq = "y''";
    if (b) eq += ` ${signedInt(b)} y'`;
    if (c) eq += ` ${signedInt(c)} y`;
    const exprB = b ? `${signedInt(b)} r` : "";
    const exprC = c ? signedInt(c) : "";
    return intAnswer(
      small,
      `方程 ${eq} = 0 的两个特征根中较小的是？`,
      `特征方程 r²${exprB}${exprC}=0，因式分解为 ${rootFactor(r1)}${rootFactor(r2)}=0，根为 ${r1}、${r2}。`,
      "常系数线性方程", Math.min(5, 2 + Math.floor(level / 2)),
      ["把 y=e^{rx} 代入，得到特征方程。", "先算判别式，再求两个根。"],
      [`特征方程 r²${exprB}${exprC}=0。`,
        `因式分解得 ${rootFactor(r1)}${rootFactor(r2)}=0。`,
        `较小根为 ${small}。`],
      "先写特征方程；根的类型决定通解是指数、重根还是三角函数。");
  }
  const a = rng.choice([-3, -2, -1, 1, 2, 3]);
  const r = rng.randint(-5, 5);
  return intAnswer(
    r,
    `自治方程 y'=${a}(y-${r}) 的平衡点是？`,
    `令 y'=0，得 y=${r}。`,
    "平衡点", Math.min(5, 1 + Math.floor(level / 2)),
    ["平衡点满足 y'=0。", "解一次方程即可。"],
    [`令 ${a}(y-${r})=0。`, `得到 y=${r}。`],
    "", "种群平衡、温度平衡与市场均衡");
}

function calcComplex(rng: RNG, level: number): Dict {
  const pick = rng.choice(["mod", "arg", "power", "residue"]);
  if (pick === "mod") {
    let a = rng.randint(-6, 6);
    let b = rng.randint(-6, 6);
    while (a === 0 && b === 0) {
      a = rng.randint(-6, 6);
      b = rng.randint(-6, 6);
    }
    const val = Math.hypot(a, b);
    return floatAnswer(
      roundTo(val, 6), `z=${a}${signedInt(b)}i，|z| = ?`,
      `|z|=√(a²+b²)=√(${a * a}+${b * b})=${val.toFixed(4)}。`,
      "复数的模", Math.min(5, 1 + Math.floor(level / 2)),
      "",
      ["复数的模是实部与虚部平方和的平方根。", "注意虚部系数 b 可能为负。"],
      [`实部平方 ${a * a}，虚部平方 ${b * b}。`,
        `相加后开方得 ${val.toFixed(4)}。`],
      "", "交流电的幅值与信号能量");
  }
  if (pick === "arg") {
    const [a, b] = rng.choice([[1, 1], [1, -1], [-1, 1], [-1, -1],
      [1, 0], [0, 1], [-1, 0], [0, -1]]);
    const val = argDegrees(a, b);
    return intAnswer(
      val, `z=${a}${signedInt(b)}i 的辐角主值（单位：度）是？`,
      `点 (${a},${b}) 所在象限对应辐角 ${val}°。`,
      "复数的辐角", Math.min(5, 2 + Math.floor(level / 2)),
      ["辐角主值通常取 (-180°, 180°]。", "先看实部、虚部的符号确定象限。"],
      [`实部 ${a}，虚部 ${b}。`,
        `对应象限的角为 ${val}°。`],
      "辐角别只看 atan(b/a)，要先判象限再修正。");
  }
  if (pick === "power") {
    const [a, b] = rng.choice([[1, 1], [1, -1], [2, 1], [1, 2]]);
    const n = rng.randint(2, 4);
    let real = 1;
    let imag = 0;
    for (let i = 0; i < n; i += 1) {
      const nr = real * a - imag * b;
      const ni = real * b + imag * a;
      real = nr;
      imag = ni;
    }
    const which = rng.choice(["实部", "虚部"]);
    const val = which === "实部" ? real : imag;
    return intAnswer(
      val, `z=${a}${signedInt(b)}i，z^${n} 的${which}是？`,
      `用复数乘法或 De Moivre 公式逐步计算，z^${n}=${real}${signedInt(imag)}i。`,
      "复数的乘方", Math.min(5, 2 + Math.floor(level / 2)),
      ["先算 z²，再继续乘到 z^n。", "用 (a+bi)(c+di)=(ac-bd)+(ad+bc)i。"],
      [`从 z¹=${a}${signedInt(b)}i 开始逐次乘 z。`,
        `第 ${n} 次乘方得到 ${real}${signedInt(imag)}i。`,
        `${which}为 ${val}。`],
      "", "旋转与周期信号");
  }
  const z0 = rng.randint(-3, 3);
  const a = rng.choice([-3, -2, -1, 1, 2, 3]);
  const b = rng.randint(-5, 5);
  const val = a * z0 + b;
  return intAnswer(
    val,
    `f(z)=(${a}z${signedInt(b)})/(z${signedInt(-z0)}) 在 z=${z0} 处的留数是？`,
    `z=${z0} 是一阶极点，留数 = 分子的极限 = ${a}×${z0}${signedInt(b)} = ${val}。`,
    "留数", Math.min(5, 3 + Math.floor(level / 2)),
    ["一阶极点 z0 的留数 = lim (z-z0)f(z)。", "把 z0 代入分子即可。"],
    [`确认 z=${z0} 是一阶极点。`,
      `留数 = lim (z-${z0})f(z)。`,
      `代入得 ${val}。`],
    "", "围道积分与信号系统的极点分析");
}

function calcGeometry(rng: RNG, level: number): Dict {
  const pick = rng.choice(["dot", "cross", "dist", "angle"]);
  const u = [rng.randint(-5, 5), rng.randint(-5, 5), rng.randint(-5, 5)];
  const v = [rng.randint(-5, 5), rng.randint(-5, 5), rng.randint(-5, 5)];
  if (pick === "dot") {
    let val = 0;
    for (let i = 0; i < u.length; i += 1) val += (u[i] as number) * (v[i] as number);
    return intAnswer(
      val, `u=${vec(u)}，v=${vec(v)}，u·v = ?`,
      `点积等于对应分量乘积之和：${val}。`,
      "向量点积", Math.min(5, 1 + Math.floor(level / 2)),
      ["u·v=u1v1+u2v2+u3v3。", "逐项相乘再相加，注意负号。"],
      [`对应分量相乘：${u.map((x, i) => `${x}×${v[i]}`).join("，")}。`,
        `相加得 ${val}。`],
      "", "功=力·位移、推荐系统相似度");
  }
  if (pick === "cross") {
    const cx = u[1] * v[2] - u[2] * v[1];
    const cy = u[2] * v[0] - u[0] * v[2];
    const cz = u[0] * v[1] - u[1] * v[0];
    const val = Math.sqrt(cx * cx + cy * cy + cz * cz);
    return floatAnswer(
      roundTo(val, 6), `u=${vec(u)}，v=${vec(v)}，|u×v| = ?`,
      `叉积 u×v=(${cx},${cy},${cz})，其模为 ${val.toFixed(4)}。`,
      "向量叉积", Math.min(5, 2 + Math.floor(level / 2)),
      "",
      ["先算叉积的三个分量。", "|u×v| 等于两向量张成平行四边形的面积。"],
      [`cx=u2v3-u3v2=${cx}。`,
        `cy=u3v1-u1v3=${cy}，cz=u1v2-u2v1=${cz}。`,
        `模为 √(${cx}²+${cy}²+${cz}²)=${val.toFixed(4)}。`],
      "", "力矩、法向量与图形学中的面积");
  }
  if (pick === "dist") {
    let a = rng.randint(-3, 3);
    let b = rng.randint(-3, 3);
    let c = rng.randint(-3, 3);
    while (a === 0 && b === 0 && c === 0) {
      a = rng.randint(-3, 3);
      b = rng.randint(-3, 3);
      c = rng.randint(-3, 3);
    }
    const d = rng.randint(-5, 5);
    const p = [rng.randint(-4, 4), rng.randint(-4, 4), rng.randint(-4, 4)];
    const num = Math.abs(a * p[0] + b * p[1] + c * p[2] + d);
    const den = Math.sqrt(a * a + b * b + c * c);
    const val = num / den;
    return floatAnswer(
      roundTo(val, 6),
      `点 P${vec(p)} 到平面 ${a}x${signedInt(b)}y${signedInt(c)}z${signedInt(d)}=0 的距离是？`,
      `d=|ax0+by0+cz0+d|/√(a²+b²+c²)=${num}/${den.toFixed(4)}=${val.toFixed(4)}。`,
      "点到平面距离", Math.min(5, 2 + Math.floor(level / 2)),
      "",
      ["代入点到平面距离公式。", "分母是法向量 (a,b,c) 的模。"],
      [`分子 |${a}×${p[0]}${signedInt(b)}×${p[1]}${signedInt(c)}×${p[2]}${signedInt(d)}|=${num}。`,
        `分母 √(${a}²+${b}²+${c}²)=${den.toFixed(4)}。`,
        `相除得 ${val.toFixed(4)}。`],
      "", "计算机图形学、机器人避障与误差度量");
  }
  let ua = [rng.randint(-3, 3), rng.randint(-3, 3), rng.randint(-3, 3)];
  let va = [rng.randint(-3, 3), rng.randint(-3, 3), rng.randint(-3, 3)];
  const norm2 = (w: number[]): number => w.reduce((s, x) => s + x * x, 0);
  while (norm2(ua) === 0 || norm2(va) === 0) {
    ua = [rng.randint(-3, 3), rng.randint(-3, 3), rng.randint(-3, 3)];
    va = [rng.randint(-3, 3), rng.randint(-3, 3), rng.randint(-3, 3)];
  }
  let dot = 0;
  for (let i = 0; i < ua.length; i += 1) dot += (ua[i] as number) * (va[i] as number);
  const nu = Math.sqrt(norm2(ua));
  const nv = Math.sqrt(norm2(va));
  const cosv = dot / (nu * nv);
  return floatAnswer(
    roundTo(cosv, 6), `u=${vec(ua)}，v=${vec(va)}，两向量夹角的余弦是？`,
    `cos θ=(u·v)/(|u||v|)=${dot}/(${nu.toFixed(4)}×${nv.toFixed(4)})=${cosv.toFixed(4)}。`,
    "向量夹角", Math.min(5, 2 + Math.floor(level / 2)),
    "",
    ["cos θ=(u·v)/(|u||v|)。", "先算点积，再分别算两个模。"],
    [`u·v=${dot}。`,
      `|u|=${nu.toFixed(4)}，|v|=${nv.toFixed(4)}。`,
      `cos θ=${cosv.toFixed(4)}。`],
    "", "相似度、光照模型与姿态估计");
}

function exp0(n: number): string {
  return n.toExponential(0).replace(/e([+-])(\d)$/, "e$10$2");
}

function calcNumerical(rng: RNG, level: number): Dict {
  const pick = rng.choice(["bisect", "newton", "trap", "simpson", "lagrange"]);
  if (pick === "bisect") {
    const c = rng.randint(2, 100);
    const a = 1;
    const b = isqrt(c) + 2;
    const tol = rng.choice([1e-2, 1e-3, 1e-4]);
    const n = Math.max(1, Math.ceil(Math.log2((b - a) / tol)));
    return intAnswer(
      n,
      `用二分法求 x²-${c}=0 在 [${a},${b}] 内达到 ${exp0(tol)} 精度，至少需要多少次迭代？`,
      `每次区间减半，需要 (b-a)/2^n ≤ tol，解得 n≥ceil(log2((b-a)/tol))=${n}。`,
      "二分法", Math.min(5, 3 + Math.floor(level / 2)),
      ["每次迭代误差上限减半。", "解 (b-a)/2^n ≤ tol。"],
      [`初始区间长度 ${b - a}。`,
        `要求 ${b - a}/2^n ≤ ${exp0(tol)}。`,
        `取对数得 n=${n}。`],
      "", "工程求根与容差控制");
  }
  if (pick === "newton") {
    const c = rng.randint(2, 100);
    const x0 = isqrt(c) + rng.randint(1, 5);
    const x1 = (x0 + c / x0) / 2;
    return floatAnswer(
      roundTo(x1, 6),
      `用 Newton 法解 f(x)=x²-${c}=0，取 x0=${x0}，求 x1。`,
      `x1=x0-f(x0)/f'(x0)=x0-(x0²-${c})/(2x0)=(x0+${c}/x0)/2=${x1.toFixed(4)}。`,
      "Newton 法", Math.min(5, 2 + Math.floor(level / 2)),
      "",
      ["Newton 迭代：x_{n+1}=x_n-f(x_n)/f'(x_n)。", "本题 f'(x)=2x。"],
      [`f(x0)=${x0}²-${c}=${x0 * x0 - c}。`,
        `f'(x0)=2×${x0}=${2 * x0}。`,
        `x1=${x1.toFixed(4)}。`],
      "", "快速求平方根与工程迭代");
  }
  const a = rng.randint(-2, 3);
  const b = a + rng.randint(1, 3);
  const p = rng.randint(1, 3);
  const q = rng.randint(-3, 3);
  const r = rng.randint(-5, 5);
  const f = (x: number): number => p * x * x + q * x + r;
  if (pick === "trap") {
    const val = ((b - a) * (f(a) + f(b))) / 2;
    return floatAnswer(
      roundTo(val, 6),
      `用单区间梯形公式近似 ∫_${a}^${b} (${p}x²${signedInt(q)}x${signedInt(r)}) dx。`,
      `T=(b-a)[f(a)+f(b)]/2=${b - a}×${(f(a) + f(b)).toFixed(4)}/2=${val.toFixed(4)}。`,
      "梯形公式", Math.min(5, 2 + Math.floor(level / 2)),
      "",
      ["梯形公式 T=(b-a)(f(a)+f(b))/2。", "先分别算 f(a) 与 f(b)。"],
      [`f(${a})=${f(a)}，f(${b})=${f(b)}。`,
        `区间长度 ${b - a}。`,
        `T=${val.toFixed(4)}。`],
      "", "工程积分、累积流量与面积估算");
  }
  if (pick === "simpson") {
    const s = rng.randint(-3, 3);
    const f3 = (x: number): number => p * x ** 3 + q * x * x + r * x + s;
    const mid = (a + b) / 2;
    const val = ((b - a) * (f3(a) + 4 * f3(mid) + f3(b))) / 6;
    return floatAnswer(
      roundTo(val, 6),
      `用 Simpson 公式近似 ∫_${a}^${b} (${p}x³${signedInt(q)}x²${signedInt(r)}x${signedInt(s)}) dx。`,
      `S=(b-a)[f(a)+4f(mid)+f(b)]/6=${b - a}×${(f3(a) + 4 * f3(mid) + f3(b)).toFixed(4)}/6=${val.toFixed(4)}。`,
      "Simpson 公式", Math.min(5, 3 + Math.floor(level / 2)),
      "",
      ["Simpson 公式 S=(b-a)[f(a)+4f(m)+f(b)]/6。", "m 是区间中点。"],
      [`中点 m=${mid.toFixed(1)}，f(m)=${f3(mid).toFixed(4)}。`,
        `f(a)+4f(m)+f(b)=${(f3(a) + 4 * f3(mid) + f3(b)).toFixed(4)}。`,
        `乘以 (b-a)/6 得 ${val.toFixed(4)}。`],
      "", "科学计算中的高精度积分");
  }
  const y0 = rng.randint(-5, 5);
  const y1 = rng.randint(-5, 5);
  const y2 = rng.randint(-5, 5);
  const val = y0 - 3 * y1 + 3 * y2;
  return intAnswer(
    val,
    `已知过 (0,${y0})、(1,${y1})、(2,${y2}) 的二次插值多项式，求 x=3 处的值。`,
    "在节点 0,1,2 上，x=3 的 Lagrange 基函数值为 1、-3、3，"
    + `所以 P(3)=${y0}-3×${y1}+3×${y2}=${val}。`,
    "Lagrange 插值", Math.min(5, 3 + Math.floor(level / 2)),
    ["二次插值在三个节点上唯一。", "算 x=3 处的三个 Lagrange 基函数值。"],
    ["L0(3)=(3-1)(3-2)/((0-1)(0-2))=1。",
      "L1(3)=(3-0)(3-2)/((1-0)(1-2))=-3。",
      "L2(3)=(3-0)(3-1)/((2-0)(2-1))=3。",
      `P(3)=${y0}-3×${y1}+3×${y2}=${val}。`],
    "", "实验数据补点与传感器标定");
}

function calcModeling(rng: RNG, level: number): Dict {
  const pick = rng.choice(["compound", "bayes", "cooling", "lp", "eoq"]);
  if (pick === "compound") {
    const p0 = rng.choice([10000, 20000, 50000, 100000]);
    const rate = rng.choice([0.03, 0.04, 0.05, 0.06, 0.08]);
    const n = rng.randint(5, 20);
    const val = p0 * (1 + rate) ** n;
    return floatAnswer(
      roundTo(val, 2),
      `本金 ${p0} 元，年利率 ${(rate * 100).toFixed(0)}%，按年复利，${n} 年后的本息和约为多少元？`,
      `A=P(1+r)^n=${p0}×(1+${rate.toFixed(2)})^${n}=${val.toFixed(2)}。`,
      "复利模型", Math.min(5, 1 + Math.floor(level / 2)),
      "",
      ["按年复利公式 A=P(1+r)^n。", "r 用小数，不要写成百分数。"],
      ["写出公式 A=P(1+r)^n。",
        `代入 P=${p0}、r=${rate.toFixed(2)}、n=${n}。`,
        `得到 ${val.toFixed(2)} 元。`],
      "复利题先确认期数单位；月利率要换成月数。",
      "存款、房贷、信用卡与长期理财");
  }
  if (pick === "bayes") {
    const prev = rng.choice([0.005, 0.01, 0.02, 0.05]);
    const sens = rng.choice([0.9, 0.95, 0.99]);
    const spec = rng.choice([0.9, 0.95, 0.99]);
    const fpr = 1 - spec;
    const post = (prev * sens) / (prev * sens + (1 - prev) * fpr);
    return floatAnswer(
      roundTo(post, 6),
      `某病患病率 ${(prev * 100).toFixed(1)}%，检测灵敏度 ${(sens * 100).toFixed(0)}%，`
      + `特异度 ${(spec * 100).toFixed(0)}%。阳性后实际患病的概率约为？`,
      `后验 = ${prev.toFixed(4)}×${sens.toFixed(2)} / `
      + `(${prev.toFixed(4)}×${sens.toFixed(2)} + ${(1 - prev).toFixed(4)}×${fpr.toFixed(2)}) = ${post.toFixed(4)}。`,
      "Bayes 模型", Math.min(5, 3 + Math.floor(level / 2)),
      "",
      ["先写 Bayes 公式。", "分母要加上健康人假阳性的部分。"],
      [`患病且阳性：${prev.toFixed(4)}×${sens.toFixed(2)}=${(prev * sens).toFixed(5)}。`,
        `健康但阳性：${(1 - prev).toFixed(4)}×${fpr.toFixed(2)}=${((1 - prev) * fpr).toFixed(5)}。`,
        `后验概率 ${post.toFixed(4)}。`],
      "低患病率时，假阳性会把阳性后验概率拉得很低。",
      "医学筛查、风控与垃圾邮件过滤");
  }
  if (pick === "cooling") {
    const tenv = 20;
    const t0 = rng.choice([80, 90, 100]);
    const k = rng.choice([0.1, 0.2, 0.3]);
    const t = rng.randint(5, 30);
    const factor = Math.exp(-k * t);
    const val = tenv + (t0 - tenv) * factor;
    return floatAnswer(
      roundTo(val, 2),
      `物体初始温度 ${t0}°C，环境温度 20°C，冷却系数 k=${k.toFixed(1)}。`
      + `按 T(t)=T_env+(T0-T_env)e^{-kt}，t=${t} 时温度约为？`,
      `T(${t})=20+(${t0}-20)e^{-${k.toFixed(1)}×${t}}=${val.toFixed(2)}°C。`,
      "冷却模型", Math.min(5, 2 + Math.floor(level / 2)),
      "",
      ["先算初始温差 T0-T_env。", "温差按 e^{-kt} 衰减，再加回环境温度。"],
      [`初始温差 ${t0}-20=${t0 - 20}。`,
        `衰减因子 e^{-${k.toFixed(1)}×${t}}=${factor.toFixed(4)}。`,
        `T=20+${t0 - 20}×${factor.toFixed(4)}=${val.toFixed(2)}°C。`],
      "", "食品冷却、设备散热与建筑热工");
  }
  if (pick === "lp") {
    const aCap = rng.randint(5, 15);
    const bCap = rng.randint(5, 15);
    const sCap = rng.randint(Math.max(aCap, bCap), aCap + bCap);
    const p = rng.randint(1, 10);
    const q = rng.randint(1, 10);
    const [point, val] = lpMax(aCap, bCap, sCap, p, q);
    return intAnswer(
      val,
      `在约束 x≥0，y≥0，x≤${aCap}，y≤${bCap}，x+y≤${sCap} 下，`
      + `最大化 ${p}x+${q}y。最大值是？`,
      "线性规划最优值在可行域顶点取得；"
      + `最优点为 (${point[0]},${point[1]})，`
      + `最大值为 ${p}×${point[0]}+${q}×${point[1]}=${val}。`,
      "线性规划", Math.min(5, 3 + Math.floor(level / 2)),
      ["先画出可行域，最优值在顶点。", "把每个顶点的坐标代入目标函数比较。"],
      [`可行域顶点包括 (0,0)、(${aCap},0)、(0,${bCap}) 及约束交点。`,
        `逐点代入 ${p}x+${q}y。`,
        `最优点 (${point[0]},${point[1]})，最大值 ${val}。`],
      "线性规划先画可行域；有界闭区域上比较各顶点即可。",
      "生产计划、资源分配与排班");
  }
  const demand = rng.randint(1000, 10000);
  const orderCost = rng.choice([50, 100, 200]);
  const holdCost = rng.choice([1, 2, 5, 10]);
  const val = Math.sqrt((2 * demand * orderCost) / holdCost);
  return floatAnswer(
    roundTo(val, 2),
    `年需求 D=${demand}，每次订货成本 S=${orderCost}，单位年持有成本 H=${holdCost}。`
    + "经济订货批量 EOQ=√(2DS/H) 约为？",
    `EOQ=√(2×${demand}×${orderCost}/${holdCost})=${val.toFixed(2)}。`,
    "库存模型", Math.min(5, 2 + Math.floor(level / 2)),
    "",
    ["EOQ 公式是 √(2DS/H)。", "先算根号内的 2DS/H。"],
    [`2DS=2×${demand}×${orderCost}=${2 * demand * orderCost}。`,
      `除以 H=${holdCost} 后开方。`,
      `EOQ=${val.toFixed(2)}。`],
    "", "库存管理、补货与供应链成本");
}

function calcAnalysis1(rng: RNG, level: number): Dict {
  return calcAnalysis(rng, level, ["sinx", "poly", "deriv"]);
}

function calcAnalysis2(rng: RNG, level: number): Dict {
  return calcAnalysis(rng, level, ["intpow", "intexp", "geom", "taylor"]);
}

function calcAnalysis3(rng: RNG, level: number): Dict {
  const pick = rng.choice(["partial", "double", "green"]);
  if (pick === "partial") {
    const a = rng.randint(-3, 3);
    const b = rng.randint(-3, 3);
    const c = rng.randint(-3, 3);
    const d = rng.randint(-5, 5);
    const e = rng.randint(-5, 5);
    const x0 = rng.randint(-2, 2);
    const y0 = rng.randint(-2, 2);
    const which = rng.choice(["x", "y"]);
    const val = which === "x" ? (2 * a * x0 + b * y0 + d) : (b * x0 + 2 * c * y0 + e);
    const expr = polyExpr([[a, "x²"], [b, "xy"], [c, "y²"], [d, "x"], [e, "y"]]);
    const dexpr = which === "x"
      ? polyExpr([[2 * a, "x"], [b, "y"], [d, ""]])
      : polyExpr([[b, "x"], [2 * c, "y"], [e, ""]]);
    return intAnswer(
      val,
      `f(x,y)=${expr}，求 f_${which}(${x0},${y0})。`,
      `对 ${which} 求偏导时把另一个变量当常数：f_${which}=${dexpr}，代入得 ${val}。`,
      "偏导数", Math.min(5, 2 + Math.floor(level / 2)),
      ["对 x 求偏导时把 y 当常数，反之亦然。",
        "先写偏导函数，再代入点的坐标。"],
      [`写出 f_${which} 的表达式。`,
        `把 (${x0},${y0}) 代入并计算。`,
        `得到 ${val}。`],
      "", "多元函数的梯度、切平面与误差传播");
  }
  if (pick === "double") {
    const x1 = rng.randint(0, 2);
    const x2 = x1 + rng.randint(1, 3);
    const y1 = rng.randint(0, 2);
    const y2 = y1 + rng.randint(1, 3);
    const a = rng.randint(-3, 3);
    const b = rng.randint(-3, 3);
    const c = rng.randint(-3, 3);
    const termX = (a * (x2 * x2 - x1 * x1) / 2) * (y2 - y1);
    const termY = b * (x2 - x1) * ((y2 * y2 - y1 * y1) / 2);
    const termC = c * (x2 - x1) * (y2 - y1);
    const val = termX + termY + termC;
    const expr = polyExpr([[a, "x"], [b, "y"], [c, ""]]);
    return floatAnswer(
      roundTo(val, 6),
      `计算 ∬_R (${expr}) dA，其中 R=[${x1},${x2}]×[${y1},${y2}]。`,
      `利用线性性拆成三项：∬ax dA + ∬by dA + ∬c dA，分别积分后相加得 ${val.toFixed(4)}。`,
      "重积分", Math.min(5, 3 + Math.floor(level / 2)),
      "",
      ["矩形区域上可以分别对 x、y 积分。",
        "利用积分的线性性，把多项式拆成三项。"],
      [`∬ ax dA = ${termX.toFixed(4)}。`,
        `∬ by dA = ${termY.toFixed(4)}。`,
        `∬ c dA = ${termC.toFixed(4)}。`,
        `三项相加得 ${val.toFixed(4)}。`],
      "", "面积、平均值、总质量与概率密度积分");
  }
  const a = rng.randint(1, 5);
  const val = 2 * a * a;
  return intAnswer(
    val,
    `沿正方形 [0,${a}]×[0,${a}] 的边界逆时针方向，计算 ∮ -y dx + x dy。`,
    `Green 公式：Q_x-P_y=1-(-1)=2，区域面积 ${a}²=${a * a}，积分为 2×${a * a}=${val}。`,
    "Green 公式", Math.min(5, 3 + Math.floor(level / 2)),
    ["先确认曲线方向与 P、Q。", "Green 公式把线积分换成二重积分。"],
    ["P=-y，Q=x，Q_x-P_y=2。",
      `区域是边长 ${a} 的正方形，面积 ${a * a}。`,
      `线积分 = 2×面积 = ${val}。`],
    "", "环量、旋度与平面流体");
}

function calcPoly1(rng: RNG, level: number): Dict {
  const a = rng.randint(-4, 4);
  const b = rng.randint(-4, 4);
  const c = rng.randint(-4, 4);
  const d = rng.randint(-4, 4);
  const val = d ** 3 + a * d * d + b * d + c;
  const expr = polyExpr([[1, "x³"], [a, "x²"], [b, "x"], [c, ""]]);
  return intAnswer(
    val,
    `f(x)=${expr}，求 f(x) 除以 x${signedInt(-d)} 的余数。`,
    `余数定理：余数 = f(${d}) = ${d}³${signedInt(a)}×${d}²${signedInt(b)}×${d}${signedInt(c)} = ${val}。`,
    "多项式", Math.min(5, 2 + Math.floor(level / 2)),
    ["除以 x-d 的余数就是 f(d)。", "把 d 代入 f(x) 计算。"],
    ["写出余数定理：r=f(d)。",
      `代入 d=${d}。`,
      `得到余数 ${val}。`],
    "多项式除法先用余数定理，能避免长除法算错。",
    "多项式求值、编码与校验");
}

function calcQuadform(rng: RNG, level: number): Dict {
  const a = rng.randint(1, 5);
  const c = rng.randint(1, 5);
  const b = rng.randint(-4, 4);
  const val = a * c - b * b;
  return intAnswer(
    val,
    `二次型 f(x,y)=${a}x²${signedInt(2 * b)}xy${signedInt(c)}y² 的矩阵行列式是？`,
    `二次型的对称矩阵是 [[${a},${b}],[${b},${c}]]，行列式 = ${a}×${c}-${b}² = ${val}。`,
    "二次型", Math.min(5, 3 + Math.floor(level / 2)),
    ["先写成 1/2 x^T A x 的对称矩阵。", "交叉项系数 2b 对应矩阵的 b。"],
    [`矩阵 A=[[${a},${b}],[${b},${c}]]。`,
      `det(A)=${a}×${c}-${b}²。`,
      `得到 ${val}；若 a>0 且 det>0 则正定。`],
    "二次型正定先看顺序主子式；二阶只需 a>0 且 ac-b²>0。",
    "最优化中的凸性、稳定性与数据降维");
}

function calcTransform(rng: RNG, level: number): Dict {
  const a = rng.randint(-4, 4);
  const b = rng.randint(-4, 4);
  const c = rng.randint(-4, 4);
  const d = rng.randint(-4, 4);
  const val = a * d - b * c;
  return intAnswer(
    val,
    `线性变换 T(x,y)=(${a}x${signedInt(b)}y, ${c}x${signedInt(d)}y) 的矩阵行列式是？`,
    `T 的矩阵为 [[${a},${b}],[${c},${d}]]，行列式 = ${a}×${d}-${b}×${c} = ${val}。`,
    "线性变换", Math.min(5, 2 + Math.floor(level / 2)),
    ["把 T(1,0) 和 T(0,1) 作为矩阵的两列。", "二阶行列式 ad-bc。"],
    [`矩阵 A=[[${a},${b}],[${c},${d}]]。`,
      `det(A)=${a}×${d}-${b}×${c}。`,
      `得到 ${val}；det≠0 时变换可逆。`],
    "", "坐标变换、图像缩放旋转与机器人运动学");
}

function calcAlgebra1(rng: RNG, level: number): Dict {
  const pick = rng.choice(["det2", "det3", "rank", "solve", "poly"]);
  if (pick === "poly") return calcPoly1(rng, level);
  return calcAlgebra(rng, level, [pick]);
}

function calcAlgebra2(rng: RNG, level: number): Dict {
  const pick = rng.choice(["eigen", "trace", "quadform", "transform"]);
  if (pick === "quadform") return calcQuadform(rng, level);
  if (pick === "transform") return calcTransform(rng, level);
  return calcAlgebra(rng, level, [pick]);
}

function calcDiscrete(rng: RNG, level: number): Dict {
  const pick = rng.choice(["comb", "perm", "edges", "subset", "leaves"]);
  if (pick === "comb") {
    const n = rng.randint(5, 9);
    const k = rng.randint(2, Math.min(4, n - 1));
    const val = comb(n, k);
    return intAnswer(val, `C(${n},${k}) = ?`,
      `组合数 C(n,k)=n!/(k!(n-k)!)，代入得 ${val}。`,
      "组合计数", Math.min(5, 1 + Math.floor(level / 2)));
  }
  if (pick === "perm") {
    const n = rng.randint(4, 7);
    const k = rng.randint(2, 3);
    const val = perm(n, k);
    return intAnswer(val, `P(${n},${k}) = ?`,
      `排列数 P(n,k)=n!/(n-k)!，代入得 ${val}。`,
      "组合计数", Math.min(5, 1 + Math.floor(level / 2)));
  }
  if (pick === "edges") {
    const n = rng.randint(4, 8);
    const val = (n * (n - 1)) / 2;
    return intAnswer(val, `完全图 K_${n} 有多少条边？`,
      `每对顶点一条边，共 C(${n},2)=${val} 条。`,
      "图论基础", Math.min(5, 1 + Math.floor(level / 2)));
  }
  if (pick === "subset") {
    const n = rng.randint(3, 8);
    const val = 2 ** n;
    return intAnswer(val, `一个 ${n} 元集合有多少个子集？`,
      `每个元素选或不选，共 2^${n}=${val} 个。`,
      "集合与关系", Math.min(5, 1 + Math.floor(level / 2)));
  }
  const n = rng.randint(4, 9);
  return intAnswer(2, `一棵有 ${n} 个顶点的树至少有几个叶子？`,
    "n≥2 的树至少有 2 个叶子，路径图恰好达到 2。",
    "树", Math.min(5, 2 + Math.floor(level / 2)));
}

type CalcGenerator = (rng: RNG, level: number) => Dict;

export const CALC_GENERATORS: Record<string, CalcGenerator> = {
  analysis: calcAnalysis,
  algebra: calcAlgebra,
  number: calcNumber,
  abstract: calcAbstract,
  probability: calcProbability,
  statistics: calcStatistics,
  ode: calcOde,
  complex: calcComplex,
  geometry: calcGeometry,
  numerical: calcNumerical,
  modeling: calcModeling,
  discrete: calcDiscrete,
};

// 选课粒度到生成器的映射
export const COURSE_GENERATORS: Record<string, CalcGenerator> = {
  analysis1: calcAnalysis1,
  analysis2: calcAnalysis2,
  analysis3: calcAnalysis3,
  algebra1: calcAlgebra1,
  algebra2: calcAlgebra2,
  number: calcNumber,
  abstract: calcAbstract,
  probability: calcProbability,
  statistics: calcStatistics,
  ode: calcOde,
  complex: calcComplex,
  geometry: calcGeometry,
  numerical: calcNumerical,
  modeling: calcModeling,
  discrete: calcDiscrete,
};

/** 对齐 Python _fmt：布尔→正确/错误；整数→不带小数；其余保留至多 6 位。 */
export function fmt(v: unknown): string {
  if (typeof v === "boolean") return v ? "正确" : "错误";
  if (typeof v === "number") {
    if (Math.abs(v - Math.round(v)) < 1e-9) return String(Math.trunc(Math.round(v)));
    return v.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  }
  return str(v);
}

function optionText(q: Dict): Record<string, string> {
  const out: Record<string, string> = {};
  const opts = Array.isArray(q["options"]) ? q["options"] as Dict[] : [];
  for (const o of opts) out[str(o["id"])] = str(o["text"]);
  return out;
}

function publicQuestion(q: Dict): Dict {
  const out: Dict = {
    id: q["id"], subject: q["subject"],
    subject_name: SUBJECT_NAMES[str(q["subject"])] ?? str(q["subject"]),
    course: q["course"] ?? null,
    course_name: COURSE_NAMES[str(q["course"])] ?? (q["course"] ?? ""),
    kind: q["kind"], prompt: q["prompt"],
    difficulty: q["difficulty"], skill: q["skill"] ?? "",
    hints: Array.isArray(q["hints"]) ? (q["hints"] as unknown[]).slice() : [],
    scene: q["scene"] ?? "",
  };
  if (str(q["kind"]) === "calc") {
    out["unit"] = q["unit"] ?? "";
    out["answer_type"] = "number";
  }
  if (str(q["kind"]) === "counter") out["options"] = q["options"];
  if (str(q["kind"]) === "tf") {
    out["options"] = [{ id: "true", text: "正确" }, { id: "false", text: "错误" }];
  }
  return out;
}

// ------------------------------------------------------------
// 对局仓库
// ------------------------------------------------------------

export const ROUNDS = new Map<string, Dict>();
export const PAPERS = new Map<string, Dict>();

function gcLocked(now = Date.now() / 1000): void {
  for (const [rid, v] of ROUNDS) {
    if (now - num(v["created"]) > ROUND_TTL_SEC) ROUNDS.delete(rid);
  }
}

function expandSubject(s: string): string[] {
  if (s === "analysis") return ["analysis1", "analysis2", "analysis3"];
  if (s === "algebra") return ["algebra1", "algebra2"];
  return s in COURSE_NAMES ? [s] : [];
}

function normalizeCourses(courses: unknown = null, subjects: unknown = null): string[] {
  const out: string[] = [];
  const courseList: unknown[] = typeof courses === "string"
    ? [courses]
    : (Array.isArray(courses) ? courses : []);
  for (const c of courseList) {
    if (typeof c === "string" && c in COURSE_NAMES && !out.includes(c)) out.push(c);
  }
  if (!out.length && subjects !== null && subjects !== undefined) {
    const subjectList: unknown[] = typeof subjects === "string"
      ? [subjects]
      : (Array.isArray(subjects) ? subjects : []);
    for (const s of subjectList) {
      if (typeof s !== "string") continue;
      for (const c of expandSubject(s)) {
        if (!out.includes(c)) out.push(c);
      }
    }
  }
  return out.length ? out : COURSE_ORDER.slice();
}

/** 题目所属选课粒度：优先用显式 course，否则按学科 + 知识点推断。 */
export function conceptCourse(q: Dict): string | null {
  const c = q["course"];
  if (typeof c === "string" && c) return c;
  return courseOf(q["subject"], q["skill"] ?? "");
}

function pickConcept(
  rng: RNG, courses: string[], kind: string, level: number, used: Set<string>,
): Dict {
  const list = courses && courses.length ? courses : COURSE_ORDER.slice();
  const poolOf = (courseList: string[], respectUsed = true, respectLevel = true): Dict[] =>
    CONCEPTS.filter((q) => {
      const c = conceptCourse(q);
      return c !== null && courseList.includes(c) && str(q["kind"]) === kind
        && (!respectUsed || !used.has(str(q["prompt"])))
        && (!respectLevel || Math.abs(num(q["difficulty"]) - level) <= 2);
    });

  // 1) 先试指定课程 + 难度窗口；2) 再放宽难度；3) 再放宽到所选其它课程
  let picked: Dict | null = null;
  const ordered = [list[0] as string, ...list.filter((c) => c !== list[0])];
  for (const course of ordered) {
    let found = false;
    for (const checkLevel of [true, false]) {
      const pool = poolOf([course], true, checkLevel);
      if (pool.length) {
        picked = { ...rng.choice(pool) };
        found = true;
        break;
      }
    }
    if (found) break;
  }
  if (!picked) {
    let pool = poolOf(list, true, false);
    if (!pool.length) pool = poolOf(list, false, false);
    if (!pool.length) pool = CONCEPTS.filter((q) => str(q["kind"]) === kind);
    picked = { ...rng.choice(pool) };
  }
  let q = picked;
  if (kind === "counter") {
    const opts = Array.isArray(q["options"]) ? (q["options"] as Dict[]).map((o) => ({ ...o })) : [];
    q = { ...q, options: opts };
  }
  return decorate(q);
}

function buildQuestions(rng: RNG, level: number, courses: string[]): Dict[] {
  const kinds = ["calc", "calc", "calc", "tf", "counter"];
  rng.shuffle(kinds); // 题型顺序打散，但数量固定：3 计算 + 1 判断 + 1 反例
  const cs = courses.slice();
  rng.shuffle(cs);
  const questions: Dict[] = [];
  const used = new Set<string>();
  for (let i = 0; i < kinds.length; i += 1) {
    const kind = kinds[i] as string;
    let course = cs[i % cs.length] as string;
    let q: Dict;
    let subject: string;
    if (kind === "calc") {
      const gen = COURSE_GENERATORS[course] as CalcGenerator;
      q = gen(rng, level);
      // 计算题偶尔与上一个重复：换一次生成器
      for (let t = 0; t < 3; t += 1) {
        if (!used.has(str(q["prompt"]))) break;
        q = gen(rng, level);
      }
      subject = COURSE_PARENT[course] ?? course;
    } else {
      // 概念题优先用当前课程，其次在同批所选课程里找该题型
      const order = [course, ...cs.filter((c) => c !== course)];
      q = pickConcept(rng, order, kind, level, used);
      subject = str(q["subject"]);
      course = str(q["course"]);
    }
    q["id"] = `q${i + 1}`;
    q["subject"] = subject;
    q["course"] = course;
    q = decorate(q);
    used.add(str(q["prompt"]));
    questions.push(q);
  }
  return questions;
}

export function newRound(
  level: unknown = 3, aiCount: unknown = MAX_AI, seed: number | null = null,
  subjects: unknown = null, courses: unknown = null,
): Dict {
  let lv = int(level || 3, 3);
  if (!Number.isFinite(lv)) lv = 3;
  lv = Math.max(1, Math.min(5, lv));
  const aiN = int(aiCount, MAX_AI);
  const selected = normalizeCourses(courses, subjects);
  const rng = new RNG(seed);
  const questions = buildQuestions(rng, lv, selected);
  const rid = randomBytes(6).toString("hex");
  const players: Dict[] = [{ id: HUMAN_ID, name: "你", kind: "human" }];
  const count = Math.max(0, Math.min(aiN, MAX_AI));
  for (const p of AI_PLAYERS.slice(0, count)) players.push({ ...p, kind: "ai" });
  const answers: Record<string, Dict> = {};
  for (const p of players) answers[str(p["id"])] = {};
  const round: Dict = {
    id: rid, created: Date.now() / 1000, level: lv,
    questions, players, answers,
    finished: false, rng_seed: seed, courses: selected,
  };
  gcLocked();
  ROUNDS.set(rid, round);
  return round;
}

export function publicRound(r: Dict): Dict {
  const stored = Array.isArray(r["courses"]) ? r["courses"] as string[] : [];
  const courses = stored.length ? stored : COURSE_ORDER.slice();
  const parents: string[] = [];
  for (const c of courses) {
    const p = COURSE_PARENT[c] ?? c;
    if (!parents.includes(p)) parents.push(p);
  }
  const questions = (r["questions"] as Dict[]).map(publicQuestion);
  return {
    id: r["id"], level: r["level"],
    questions,
    players: (r["players"] as Dict[]).map((p) => ({
      id: p["id"], name: p["name"], kind: p["kind"],
    })),
    courses: courses.map((c) => ({
      id: c, name: COURSE_NAMES[c] ?? c, subject: COURSE_PARENT[c] ?? c,
    })),
    subjects: parents.map((s) => ({ id: s, name: SUBJECT_NAMES[s] ?? s })),
    count: questions.length,
  };
}

function liveLocked(rid: string): [Dict | null, string] {
  gcLocked();
  const r = ROUNDS.get(rid);
  if (!r) return [null, "对局已过期，请开新的一局"];
  if (r["finished"]) return [null, "这一局已经结束了"];
  return [r, ""];
}

function normalize(value: unknown, q: Dict): unknown {
  if (value === null || value === undefined || value === "") return null;
  const kind = str(q["kind"]);
  if (kind === "calc") {
    if (typeof value === "string" && value.trim() === "") return null;
    const v = Number(value);
    return Number.isFinite(v) ? v : null;
  }
  if (kind === "tf") {
    if (typeof value === "boolean") return value;
    const s = String(value).trim().toLowerCase();
    if (["true", "1", "正确", "对"].includes(s)) return true;
    if (["false", "0", "错误", "错"].includes(s)) return false;
    return null;
  }
  const s = String(value).trim();
  const opts = Array.isArray(q["options"]) ? q["options"] as Dict[] : [];
  return opts.some((o) => str(o["id"]) === s) ? s : null;
}

export function isExactInt(value: unknown): boolean {
  const v = Number(value);
  return Math.abs(v - Math.round(v)) < 1e-9;
}

/** 把规范化后的答案转成观测里可读的文本（判分逻辑不放这里）。 */
function displayAnswer(value: unknown, q: Dict): string {
  if (value === null || value === undefined) return "未作答";
  const kind = str(q["kind"]);
  if (kind === "tf") return value ? "正确" : "错误";
  if (kind === "counter") {
    const opts = optionText(q);
    return opts[str(value)] ?? str(value);
  }
  return str(value);
}

function isCorrect(value: unknown, q: Dict): boolean {
  if (value === null || value === undefined) return false;
  const kind = str(q["kind"]);
  if (kind === "calc") {
    const ans = Number(q["answer"]);
    const v = Number(value);
    // 整数答案（gcd / φ / 秩 / 子群数 …）必须精确；小数答案允许 1% 误差
    if (isExactInt(ans)) return Math.abs(v - ans) <= 1e-6;
    return Math.abs(v - ans) <= Math.max(1e-9, Math.abs(ans) * 0.01);
  }
  return value === q["answer"];
}

function scoreOf(value: unknown, q: Dict, elapsedMs: number): number {
  if (value === null || value === undefined) return 0;
  const correct = isCorrect(value, q);
  if (!correct) {
    // 整数答案没有「接近」这回事；小数计算题按误差给部分分
    if (str(q["kind"]) === "calc" && !isExactInt(q["answer"])) {
      const ans = Number(q["answer"]);
      const err = Math.abs(Number(value) - ans) / Math.max(1e-9, Math.abs(ans));
      return Math.max(0, Math.round(100 * (1 - Math.min(1.0, err / 0.25))));
    }
    return 0;
  }
  // 速度分只奖励答对的题
  return 100 + Math.max(0, 30 - Math.trunc(Math.max(0, elapsedMs) / 1000));
}

function aiValue(ai: Dict, q: Dict, level: number, rng: RNG): unknown {
  const kind = str(q["kind"]);
  const acc = Math.min(0.95, num(ai["base"]) + 0.05 * level
    + (kind !== "calc" ? num(ai["tf_bonus"]) : num(ai["calc_bonus"])));
  const correct = rng.random() < acc;
  if (kind === "calc") {
    const ans = Number(q["answer"]);
    if (Math.abs(ans) < 1e-9) {
      // 答案为 0 时无法按比例加噪
      return correct ? 0.0 : rng.choice([-1, 1]) * rng.randint(1, 5);
    }
    if (isExactInt(ans)) {
      // 整数题模拟「算对了 / 算错了」：算对就给精确值，算错至少偏 1
      if (correct) return Math.round(ans);
      const delta = Math.max(1.0, Math.abs(ans) * 0.03);
      return ans + rng.choice([-1, 1]) * delta * rng.uniform(1.0, 2.0);
    }
    if (correct) {
      // 落在 1% 容差内，模拟「算对了」
      return ans * (1 + rng.uniform(-0.008, 0.008));
    }
    // 算错时至少偏离 3%，确保不会误判为正确
    const sign = rng.choice([-1, 1]);
    return ans * (1 + sign * rng.uniform(0.03, 0.2));
  }
  if (kind === "tf") {
    return correct ? q["answer"] : !Boolean(q["answer"]);
  }
  const opts = Array.isArray(q["options"]) ? (q["options"] as Dict[]).map((o) => str(o["id"])) : [];
  if (correct) return q["answer"];
  const wrong = opts.filter((x) => x !== q["answer"]);
  return wrong.length ? rng.choice(wrong) : q["answer"];
}

function aiReason(ai: Dict, q: Dict, value: unknown, correct: boolean): string {
  const hint = str(q["ai_hint"] || q["explain"] || "");
  const style = str(ai["style"]);
  const kind = str(q["kind"]);
  if (kind === "calc") {
    return correct
      ? `${style} 我先估量级，再算到 ${fmt(value)} 附近。`
      : `${style} 我算到了 ${fmt(value)}，但和正确答案差了一点。`;
  }
  if (kind === "tf") {
    if (!correct) {
      // 答错时不要把正确解析塞在错误判断后面：那会自相矛盾，也会提前泄露思路
      return `${style} 我判断这个命题为${value ? "真" : "假"}，这一步想当然了。`;
    }
    return `${style} 我判断这个命题为${value ? "真" : "假"}。${hint}`;
  }
  const opts = optionText(q);
  const text = opts[str(value)] ?? str(value);
  if (!correct) return `${style} 我选「${text}」，看来被干扰项骗了。`;
  return `${style} 我选「${text}」。${hint}`;
}

export function answer(
  rid: string, qid: string, value: unknown, elapsedMs: unknown = 0,
  playerId: string = HUMAN_ID,
): Dict {
  const [r, err] = liveLocked(rid);
  if (!r) throw new MathError(err);
  const q = (r["questions"] as Dict[]).find((x) => str(x["id"]) === qid);
  if (!q) throw new MathError("没有这道题");
  const answers = r["answers"] as Record<string, Dict>;
  if (!answers[playerId]) answers[playerId] = {};
  if (qid in answers[playerId]) throw new MathError("这道题已经答过了");
  const elapsed = int(elapsedMs, 0);
  const v = normalize(value, q);
  const correct = isCorrect(v, q);
  const sc = scoreOf(v, q, elapsed);
  answers[playerId][qid] = {
    value: v, correct, score: sc, elapsed_ms: elapsed,
  };

  // AI 同步作答（纯本地计算，毫秒级）
  const base = r["rng_seed"];
  const seedBase = base === null || base === undefined ? Date.now() : Number(base);
  const rng = new RNG(aiSeed(seedBase, qid));
  const aiRows: Dict[] = [];
  for (const ai of r["players"] as Dict[]) {
    if (str(ai["kind"]) !== "ai") continue;
    const aid = str(ai["id"]);
    if (!answers[aid]) answers[aid] = {};
    if (qid in answers[aid]) continue;
    const av = aiValue(ai, q, num(r["level"]), rng);
    const ac = isCorrect(av, q);
    const speed = Array.isArray(ai["speed"]) ? ai["speed"] as number[] : [1, 1];
    const ms = rng.randint(speed[0] as number, speed[1] as number) * 1000;
    const ascore = scoreOf(av, q, ms);
    const reason = aiReason(ai, q, av, ac);
    answers[aid][qid] = {
      value: av, correct: ac, score: ascore, reason,
    };
    aiRows.push({
      player_id: aid, name: ai["name"], value: av,
      correct: ac, score: ascore, reason,
    });
  }

  let answerDisplay: unknown = q["answer"];
  if (str(q["kind"]) === "counter") {
    const opts = optionText(q);
    answerDisplay = opts[str(q["answer"])] ?? q["answer"];
  }
  const courseName = COURSE_NAMES[str(q["course"])] ?? "";
  const out: Dict = {
    correct, score: sc,
    answer: answerDisplay, answer_value: q["answer"],
    explain: q["explain"] ?? "", skill: q["skill"] ?? "",
    course: q["course"] ?? null,
    course_name: courseName,
    steps: Array.isArray(q["steps"]) ? (q["steps"] as unknown[]).slice() : [],
    exam_tip: q["exam_tip"] ?? "",
    scene: q["scene"] ?? "",
    ai: aiRows,
    answered: Object.keys(answers[playerId]).length,
    total: (r["questions"] as Dict[]).length,
  };
  const userDisplay = displayAnswer(v, q);

  // 观测写在锁外：数据库 I/O 不占对局锁，也不能影响判分结果
  try {
    record({
      source: "math_arena", subject: courseName, topic: q["skill"] ?? "",
      value: { correct, score: sc, elapsed_ms: elapsed },
      evidence: `题目：${str(q["prompt"])}\n我的答案：${userDisplay}\n正确答案：${str(answerDisplay)}`,
    });
  } catch (e) {
    console.log(`[数学] 记录观测失败：${(e as Error).message}`);
  }
  return out;
}

export function finish(rid: string, playerId: string = HUMAN_ID): Dict {
  gcLocked();
  const r = ROUNDS.get(rid);
  if (!r) throw new MathError("对局已过期，请开新的一局");
  const total = (r["questions"] as Dict[]).length;
  const answers = r["answers"] as Record<string, Dict>;
  const mine = answers[playerId] ?? {};
  if (Object.keys(mine).length < total) throw new MathError("还有题目没答完");
  r["finished"] = true;
  const rows: Dict[] = [];
  for (const p of r["players"] as Dict[]) {
    const pid = str(p["id"]);
    const ans: Dict = answers[pid] ?? {};
    const values = Object.values(ans);
    rows.push({
      player_id: pid, name: p["name"], kind: p["kind"],
      score: values.reduce((s: number, x) => s + num((x as Dict)["score"]), 0),
      correct: values.filter((x) => Boolean((x as Dict)["correct"])).length,
      answered: values.length,
    });
  }
  rows.sort((a, b) => {
    const d = num(b["score"]) - num(a["score"]);
    if (d !== 0) return d;
    return num(b["correct"]) - num(a["correct"]);
  });
  rows.forEach((row, i) => {
    row["rank"] = i + 1;
  });
  const me = rows.find((x) => str(x["player_id"]) === playerId) as Dict;
  const abilityRows = (r["questions"] as Dict[]).map((q) => {
    const a: Dict = (mine[str(q["id"])] as Dict | undefined) ?? {};
    return {
      skill: q["skill"],
      correct: Boolean(a["correct"]),
      score: a["score"] || 0,
      elapsed_ms: a["elapsed_ms"] || 0,
    };
  });
  const agg = aggregate(abilityRows);
  return {
    score: me["score"], correct: me["correct"], total,
    rank: me["rank"], players: rows,
    by_skill: agg.by_skill, by_ability: agg.by_ability,
  };
}

export function resetStore(): void {
  ROUNDS.clear();
  PAPERS.clear();
}

// ------------------------------------------------------------
// 期末模拟卷
// ------------------------------------------------------------

const PAPER_TTL_SEC = 6 * 3600;
const PAPER_MIN = 5;
const PAPER_MAX = 30;

function gcPapersLocked(now = Date.now() / 1000): void {
  for (const [pid, v] of PAPERS) {
    if (now - num(v["created"]) > PAPER_TTL_SEC) PAPERS.delete(pid);
  }
}

/** 返回 [计算, 判断, 反例] 题量；概念题不足时由调用方补计算题。 */
export function paperMix(count: unknown): [number, number, number] {
  let c = int(count || 15, 15);
  if (!Number.isFinite(c)) c = 15;
  c = Math.max(PAPER_MIN, Math.min(PAPER_MAX, c));
  let tf: number;
  let counter: number;
  if (c <= 10) {
    tf = 2;
    counter = 1;
  } else if (c <= 15) {
    tf = 3;
    counter = 2;
  } else {
    tf = 4;
    counter = 3;
  }
  tf = Math.min(tf, c);
  counter = Math.min(counter, Math.max(0, c - tf));
  return [Math.max(0, c - tf - counter), tf, counter];
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** 课程与知识点列表，供前端期末设置使用。 */
export function paperMeta(): Dict {
  const skills = new Map<string, Set<string>>();
  for (const q of CONCEPTS) {
    const course = conceptCourse(q);
    if (course === null) continue;
    const skill = str(q["skill"]).trim();
    if (!skill) continue;
    let set = skills.get(course);
    if (!set) {
      set = new Set<string>();
      skills.set(course, set);
    }
    set.add(skill);
  }
  const courses = COURSE_ORDER.map((c) => ({
    id: c, name: COURSE_NAMES[c],
    skills: Array.from(skills.get(c) ?? []).sort(compareText),
  }));
  return { courses, default_count: 15, default_duration: 90 };
}

function paperPublic(q: Dict): Dict {
  const out = publicQuestion(q);
  delete out["hints"]; // 考试中不通过接口暴露提示
  return out;
}

function paperConcepts(
  course: string, kind: string, need: number, skill: string, used: Set<string>, rng: RNG,
): Dict[] {
  let pool = CONCEPTS.filter((q) => conceptCourse(q) === course
    && str(q["kind"]) === kind && !used.has(str(q["prompt"])));
  if (skill) {
    const subset = pool.filter((q) => str(q["skill"]) === skill);
    if (subset.length) pool = subset;
  }
  rng.shuffle(pool);
  return pool.slice(0, Math.max(0, need)).map((q) => {
    const item: Dict = { ...q };
    if (Array.isArray(q["hints"])) item["hints"] = (q["hints"] as unknown[]).slice();
    if (Array.isArray(q["steps"])) item["steps"] = (q["steps"] as unknown[]).slice();
    if (kind === "counter") {
      item["options"] = (Array.isArray(q["options"]) ? q["options"] as Dict[] : []).map((o) => ({ ...o }));
    }
    return item;
  });
}

function paperCalc(
  course: string, need: number, skill: string, level: number,
  used: Set<string>, rng: RNG,
): Dict[] {
  if (need <= 0) return [];
  const gen = COURSE_GENERATORS[course] as CalcGenerator;
  const picked: Dict[] = [];
  const fallback: Dict[] = [];
  const seen = new Set(used);
  for (let i = 0; i < Math.max(80, need * 50); i += 1) {
    const q = gen(rng, level);
    if (!isDict(q) || seen.has(str(q["prompt"]))) continue;
    decorate(q);
    if (seen.has(str(q["prompt"]))) continue;
    if (skill && str(q["skill"]) !== skill) {
      fallback.push(q);
      continue;
    }
    picked.push(q);
    seen.add(str(q["prompt"]));
    if (picked.length >= need) break;
  }
  if (picked.length < need && skill) {
    for (const q of fallback) {
      if (seen.has(str(q["prompt"]))) continue;
      picked.push(q);
      seen.add(str(q["prompt"]));
      if (picked.length >= need) break;
    }
  }
  return picked;
}

/** 生成一套只属于单门课程的期末模拟卷（不返回答案与提示）。 */
export function newPaper(
  course: unknown, count: unknown = 15, duration: unknown = 90, level: unknown = 3,
  skill: unknown = "", seed: number | null = null,
): Dict {
  gcPapersLocked();
  const courseId = str(course).trim();
  if (!(courseId in COURSE_NAMES)) throw new MathError("请选择一门课程");
  let lv = int(level || 3, 3);
  if (!Number.isFinite(lv)) lv = 3;
  lv = Math.max(1, Math.min(5, lv));
  let dur = int(duration || 90, 90);
  if (!Number.isFinite(dur)) dur = 90;
  dur = Math.max(10, Math.min(240, dur));
  const sk = str(skill).trim();
  let [calcNeed, tfNeed, counterNeed] = paperMix(count);
  const rng = new RNG(seed);
  const used = new Set<string>();
  const warnings: string[] = [];

  const tfQ = paperConcepts(courseId, "tf", tfNeed, sk, used, rng);
  for (const q of tfQ) used.add(str(q["prompt"]));
  const counterQ = paperConcepts(courseId, "counter", counterNeed, sk, used, rng);
  for (const q of counterQ) used.add(str(q["prompt"]));
  if (tfQ.length < tfNeed) warnings.push("判断题不足，已用计算题补足");
  if (counterQ.length < counterNeed) warnings.push("反例题不足，已用计算题补足");

  calcNeed += (tfNeed - tfQ.length) + (counterNeed - counterQ.length);
  const calcQ = paperCalc(courseId, calcNeed, sk, lv, used, rng);
  if (sk && calcQ.some((q) => str(q["skill"]) !== sk)) {
    warnings.push("该知识点的计算题不足，已混入同课程其他知识点");
  }
  if (calcQ.length < calcNeed) warnings.push("可生成的题目不足，本卷题量已自动减少");

  const questions: Dict[] = [];
  for (const q of [...calcQ, ...tfQ, ...counterQ]) {
    const item = decorate(q);
    item["subject"] = COURSE_PARENT[courseId] ?? courseId;
    item["course"] = courseId;
    questions.push(item);
  }
  rng.shuffle(questions);
  questions.forEach((q, i) => {
    q["id"] = `e${i + 1}`;
  });

  if (questions.length < PAPER_MIN) throw new MathError("这门课当前题目不足，换一门课试试");

  const pid = randomBytes(6).toString("hex");
  const paper: Dict = {
    id: pid, course: courseId, created: Date.now() / 1000,
    duration: dur, level: lv, skill: sk,
    questions, graded: false, result: null,
  };
  PAPERS.set(pid, paper);
  return {
    paper_id: pid, course: courseId,
    course_name: COURSE_NAMES[courseId],
    duration: dur, level: lv, skill: sk,
    count: questions.length, warnings,
    questions: questions.map(paperPublic),
  };
}

function stripPunct(s: string): string {
  return s.replace(/^[ \t\r\n。；;.]+|[ \t\r\n。；;.]+$/g, "");
}

/** 交卷后批量判分；考试中不返回任何答案。 */
export function gradePaper(pid: unknown, answers: unknown = null, timeMs: unknown = 0): Dict {
  gcPapersLocked();
  const paper = PAPERS.get(str(pid));
  if (!paper) throw new MathError("试卷已过期，请重新开一套");
  const byId: Record<string, unknown> = {};
  if (isDict(answers)) {
    Object.assign(byId, answers);
  } else if (Array.isArray(answers)) {
    for (const item of answers) {
      if (isDict(item) && item["qid"] !== null && item["qid"] !== undefined) {
        byId[str(item["qid"])] = item;
      }
    }
  }
  const rows: Dict[] = [];
  const skillStats = new Map<string, Dict>();
  let totalScore = 0;
  let correctCount = 0;
  for (const q of paper["questions"] as Dict[]) {
    const item = byId[str(q["id"])];
    const raw = isDict(item) ? item["value"] : item;
    let elapsed = isDict(item) ? int(item["elapsed_ms"] ?? 0, 0) : 0;
    elapsed = Math.max(0, elapsed);
    const v = normalize(raw, q);
    const correct = v !== null && isCorrect(v, q);
    const scored = v !== null ? Math.min(100, scoreOf(v, q, elapsed)) : 0;
    totalScore += scored;
    if (correct) correctCount += 1;

    let answerDisplay: unknown = q["answer"];
    if (str(q["kind"]) === "counter") {
      const opts = optionText(q);
      answerDisplay = opts[str(q["answer"])] ?? q["answer"];
    } else if (str(q["kind"]) === "tf") {
      answerDisplay = q["answer"] ? "正确" : "错误";
    }

    const skill = str(q["skill"]) || "未标注";
    let st = skillStats.get(skill);
    if (!st) {
      st = {
        skill, attempts: 0, correct: 0, score: 0, time_ms: 0,
      };
      skillStats.set(skill, st);
    }
    st["attempts"] = num(st["attempts"]) + 1;
    st["correct"] = num(st["correct"]) + (correct ? 1 : 0);
    st["score"] = num(st["score"]) + scored;
    st["time_ms"] = num(st["time_ms"]) + elapsed;

    const explain = str(q["explain"]);
    const explainKey = stripPunct(explain);
    const steps = (Array.isArray(q["steps"]) ? q["steps"] as unknown[] : [])
      .filter((s) => s && !explainKey.includes(stripPunct(str(s))));
    rows.push({
      qid: q["id"], prompt: q["prompt"] ?? "",
      kind: q["kind"], options: q["options"] ?? [],
      skill, difficulty: q["difficulty"] ?? 2,
      course: q["course"] ?? null,
      course_name: COURSE_NAMES[str(q["course"])] ?? "",
      value: v, answer: answerDisplay,
      answer_value: q["answer"],
      correct, score: scored, time_ms: elapsed,
      explain,
      steps,
      exam_tip: q["exam_tip"] ?? "",
      scene: q["scene"] ?? "",
    });
  }
  for (const st of skillStats.values()) {
    st["accuracy"] = round1(100.0 * num(st["correct"]) / Math.max(1, num(st["attempts"])));
  }
  const agg = aggregate(rows.map((row) => ({
    skill: row["skill"], correct: row["correct"],
    score: row["score"] || 0, elapsed_ms: row["time_ms"] || 0,
  })));
  const result: Dict = {
    score: round1(totalScore / Math.max(1, rows.length)),
    correct: correctCount, total: rows.length,
    accuracy: round1(100.0 * correctCount / Math.max(1, rows.length)),
    time_ms: Math.max(0, int(timeMs, 0)),
    by_skill: Array.from(skillStats.values()),
    by_ability: agg.by_ability,
    questions: rows,
  };
  paper["graded"] = true;
  paper["result"] = result;

  // 交卷后一次性落观测；批量写，失败不影响判分
  try {
    recordMany(rows.map((row) => ({
      source: "math_paper",
      subject: row["course_name"] || "",
      topic: row["skill"] || "",
      value: {
        correct: Boolean(row["correct"]),
        score: row["score"] || 0,
        elapsed_ms: row["time_ms"] || 0,
      },
      evidence: `题目：${str(row["prompt"])}\n我的答案：${displayAnswer(row["value"], row)}\n正确答案：${str(row["answer"])}`,
    })));
  } catch (e) {
    console.log(`[数学] 记录观测失败：${(e as Error).message}`);
  }
  return result;
}

export { PROOFS, proofMeta, gradeProof } from "./mathProofs.ts";


