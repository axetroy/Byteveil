/**
 * Byteveil 多场景性能基准套件（M5）。
 *
 * 测量：
 * - 编译耗时（per function）
 * - 输出体积（bytes）
 * - 冷启动耗时（序列化 + 解码 + Runtime 构造，us / 次）
 * - VM 热执行与原生执行耗时对比（ms / iter）
 * - VM 减速倍数（VM / Native）
 *
 * VM 计时运行实际生成的函数包装，并复用其 Runtime。冷启动单列为 coldUs，
 * 仅供观察，不参与回退门禁。
 *
 * 运行：`node benchmarks/bench-suite.mjs`
 * 前置：`pnpm run build`
 *
 * 结果可保存到 `benchmarks/baseline.json`，供后续 CI 比较性能回退。
 * 使用 `--save-baseline` 参数写入基线；使用 `--check-baseline` 对比基线。
 */

import { spawnSync } from "node:child_process";
import { cpus } from "node:os";
import { fileURLToPath } from "node:url";

import { compile, obfuscate } from "../packages/core/dist/index.js";
import { createExecutor } from "../packages/core/dist/advanced.js";
import { createRuntime } from "../packages/core/dist/runtime-entry.js";
import { BENCH_PROTOCOL_VERSION } from "../scripts/bench-protocol.mjs";
import { validateBaseline, validateScenario } from "./validation.mjs";

const SELF_PATH = fileURLToPath(import.meta.url);
const RESULT_PREFIX = "__BENCH_RESULT__";

const COMPILE_ITERS = 50;
/** 名义执行迭代数：自适应采样后折算回该迭代数，保持基线与历史数据可比。 */
const RUN_ITERS = 5000;

/** 统一的基准测试场景定义。 */
const scenarios = [
  {
    name: "arithmetic-sum",
    src: `function sum(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }`,
    fn: "sum",
    args: [1000],
  },
  {
    name: "object-property-access",
    src: `function get(obj) { return obj.a + obj.b.c + obj.d[0]; }`,
    fn: "get",
    args: [{ a: 1, b: { c: 2 }, d: [3] }],
  },
  {
    name: "array-sum",
    src: `function sumArr(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i]; return s; }`,
    fn: "sumArr",
    args: [Array.from({ length: 100 }, (_, i) => i)],
  },
  {
    name: "nested-loop",
    src: `function matMul(n) { let s = 0; for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) s += i * j; return s; }`,
    fn: "matMul",
    args: [50],
  },
  {
    name: "string-concat",
    src: `function concat(n) { let s = ""; for (let i = 0; i < n; i++) s += "x"; return s; }`,
    fn: "concat",
    args: [100],
  },
  {
    name: "recursive-fib",
    src: `function fib(n) { if (n <= 1) return n; return fib(n - 1) + fib(n - 2); }`,
    fn: "fib",
    args: [12],
  },
  {
    name: "conditional-branch",
    src: `function abs(x) { if (x < 0) return -x; return x; }`,
    fn: "abs",
    args: [-42],
  },
  {
    name: "logical-ops",
    src: `function check(a, b) { return a && b || !(a === b); }`,
    fn: "check",
    args: [true, false],
  },
  // 闭包捕获密集：每轮迭代创建捕获块内 let 的闭包，检验环境链 / Cell 分配。
  // 曾暴露真实语义 bug（所有闭包共享最后一轮的值），修复后作为性能场景固化。
  {
    name: "closure-capture",
    src: `function makeAccumulators(n) {
      let total = 0;
      const fns = [];
      for (let i = 0; i < n; i++) {
        let local = i;
        fns.push(function(x) { local += x; total += local; return total; });
      }
      let s = 0;
      for (let j = 0; j < fns.length; j++) s += fns[j](1);
      return s;
    }`,
    fn: "makeAccumulators",
    args: [50],
  },
  // 异常密集：循环内反复 throw / catch，检验异常表查找与处理器分派。
  {
    name: "exception-throw",
    src: `function withExceptions(n) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        try { if (i % 2 === 0) throw new Error("boom"); s += i; }
        catch (e) { s += 1; }
        finally { s += 0; }
      }
      return s;
    }`,
    fn: "withExceptions",
    args: [100],
  },
  // 深层调用：比 fib(12) 更侧重帧创建 / 操作数栈开销。
  {
    name: "deep-recursion",
    src: `function countdown(n) { if (n <= 0) return 0; return 1 + countdown(n - 1); }`,
    fn: "countdown",
    args: [80],
  },
  // 迭代器协议：for...of 走 GET_ITERATOR / ITERATOR_STEP，与下标循环互补。
  {
    name: "array-iteration",
    src: `function forOfSum(arr) { let s = 0; for (const x of arr) s += x; return s; }`,
    fn: "forOfSum",
    args: [Array.from({ length: 100 }, (_, i) => i)],
  },
  // 更多语法场景：for-in / for-of 解构、自定义迭代器、生成器、switch、
  // 标签 break、do-while、finally、模板字符串、正则、可选链等。
  {
    name: "for-in-keys",
    src: `function forInKeys(obj) {
  let n = 0;
  for (const k in obj) {
    if (typeof obj[k] === "number") n += 1;
  }
  return n;
}`,
    fn: "forInKeys",
    args: [{ a: 1, b: "x", c: 2, d: true, e: 3 }],
  },
  {
    name: "for-of-destructure",
    src: `function forOfPairs(pairs) {
  let s = 0;
  for (const [a, b] of pairs) {
    s += a * b;
  }
  return s;
}`,
    fn: "forOfPairs",
    args: [
      [
        [1, 2],
        [3, 4],
        [5, 6],
      ],
    ],
  },
  {
    name: "generator-sum",
    src: `function generatorSum(n) {
  function* naturals(m) {
    for (let i = 0; i < m; i++) {
      yield i;
    }
  }
  let s = 0;
  for (const x of naturals(n)) {
    s += x;
  }
  return s;
}`,
    fn: "generatorSum",
    args: [50],
  },
  {
    name: "custom-iterator",
    src: `function customIteratorSum(n) {
  const it = {
    [Symbol.iterator]() {
      let i = 0;
      return {
        next() {
          if (i < n) return { value: i++, done: false };
          return { value: undefined, done: true };
        },
      };
    },
  };
  let s = 0;
  for (const x of it) {
    s += x;
  }
  return s;
}`,
    fn: "customIteratorSum",
    args: [40],
  },
  {
    name: "switch-dispatch",
    src: `function switchLoop(n) {
  let acc = 0;
  for (let i = 0; i < n; i++) {
    switch (i % 5) {
      case 0:
        acc += 1;
        break;
      case 1:
        acc += 2;
        break;
      case 2:
        acc += 3;
        break;
      case 3:
        acc += 5;
        break;
      default:
        acc += 8;
    }
  }
  return acc;
}`,
    fn: "switchLoop",
    args: [200],
  },
  {
    name: "labeled-break",
    src: `function labeledSearch(matrix, target) {
  outer: for (let i = 0; i < matrix.length; i++) {
    for (let j = 0; j < matrix[i].length; j++) {
      if (matrix[i][j] === target) {
        return i * 100 + j;
      }
      if (matrix[i][j] < 0) {
        break outer;
      }
    }
  }
  return -1;
}`,
    fn: "labeledSearch",
    args: [
      Array.from({ length: 10 }, (_, i) =>
        Array.from({ length: 10 }, (_, j) => i * 10 + j),
      ),
      37,
    ],
  },
  {
    name: "do-while-sum",
    src: `function doWhileSum(n) {
  let s = 0;
  let i = 0;
  do {
    s += i;
    i++;
  } while (i < n);
  return s;
}`,
    fn: "doWhileSum",
    args: [200],
  },
  {
    name: "try-finally",
    src: `function tryFinallySum(n) {
  let s = 0;
  for (let i = 0; i < n; i++) {
    try {
      s += i;
    } finally {
      s += 1;
    }
  }
  return s;
}`,
    fn: "tryFinallySum",
    args: [100],
  },
  {
    name: "template-string",
    src: `function templateLabels(n) {
  let out = "";
  for (let i = 0; i < n; i++) {
    out += "item:" + i + ";";
  }
  return out.length;
}`,
    fn: "templateLabels",
    args: [60],
  },
  {
    name: "regex-match",
    src: `function regexCount(texts) {
  const re = /[0-9]+/g;
  let count = 0;
  for (let i = 0; i < texts.length; i++) {
    const m = texts[i].match(re);
    if (m !== null) {
      count += m.length;
    }
  }
  return count;
}`,
    fn: "regexCount",
    args: [Array.from({ length: 40 }, (_, i) => "x".repeat(i % 5) + String(i))],
  },
  {
    name: "optional-chain",
    src: `function optionalChain(objs) {
  let s = 0;
  for (let i = 0; i < objs.length; i++) {
    s += objs[i]?.a ?? 0;
    s += objs[i]?.b?.c ?? 1;
  }
  return s;
}`,
    fn: "optionalChain",
    args: [[null, { a: 1, b: { c: 2 } }, undefined, { a: 3 }, { b: null }]],
  },
  // class 类：基础实例字段/方法、继承 super、私有字段与 getter
  {
    name: "class-basic",
    src: `function classBasic(n) {
  class Point {
    constructor(x, y) {
      this.x = x;
      this.y = y;
    }
    add(other) {
      return new Point(this.x + other.x, this.y + other.y);
    }
    manhattan() {
      return Math.abs(this.x) + Math.abs(this.y);
    }
  }
  let p = new Point(0, 0);
  for (let i = 0; i < n; i++) {
    p = p.add(new Point(i, 1));
  }
  return p.manhattan();
}`,
    fn: "classBasic",
    args: [30],
  },
  {
    name: "class-inherit",
    src: `function classInherit(n) {
  class Shape {
    constructor(x) {
      this.x = x;
    }
    area() {
      return this.x * this.x;
    }
  }
  class Square extends Shape {
    constructor(x) {
      super(x);
      this.label = "sq";
    }
    describe() {
      return this.label + ":" + this.area();
    }
  }
  let s = 0;
  for (let i = 0; i < n; i++) {
    const q = new Square(i % 10);
    s += q.area() + q.describe().length;
  }
  return s;
}`,
    fn: "classInherit",
    args: [30],
  },
  {
    name: "class-private",
    src: `function classPrivate(n) {
  class Counter {
    #count = 0;
    increment() {
      this.#count += 1;
      return this.#count;
    }
    get value() {
      return this.#count;
    }
  }
  const c = new Counter();
  let s = 0;
  for (let i = 0; i < n; i++) {
    s += c.increment();
  }
  return s + c.value;
}`,
    fn: "classPrivate",
    args: [30],
  },
  // 位运算：& | ^ >> >>> ~，覆盖数值栈在纯整数负载下的表现。
  {
    name: "bitwise-ops",
    src: `function bitwiseOps(n) {
  let r = 0;
  for (let i = 0; i < n; i++) {
    r = ((r & i) | (i ^ 1)) >>> 1;
    r = r ^ (i & 3);
  }
  return r;
}`,
    fn: "bitwiseOps",
    args: [500],
  },
  // 指数运算符 **
  {
    name: "exponentiation",
    src: `function exponentiation(n) {
  let r = 1;
  for (let i = 0; i < n; i++) {
    r = 2 ** i;
  }
  return r;
}`,
    fn: "exponentiation",
    args: [20],
  },
  // 默认参数
  {
    name: "default-params",
    src: `function defaultParams(a, b = 10, c = 20) {
  return a + b + c;
}`,
    fn: "defaultParams",
    args: [5],
  },
  // rest 参数
  {
    name: "rest-params",
    src: `function restParams(...args) {
  let s = 0;
  for (let i = 0; i < args.length; i++) s += args[i];
  return s;
}`,
    fn: "restParams",
    args: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    expected: 55,
  },
  // 解构参数（对象 + 数组解构）
  {
    name: "destructuring-param",
    src: `function destructuringParam({a, b}, [c, d]) {
  return a + b + c + d;
}`,
    fn: "destructuringParam",
    args: [{ a: 1, b: 2 }, [3, 4]],
  },
  // 箭头函数（闭包捕获）
  {
    name: "arrow-fn",
    src: `function arrowFn(n) {
  const f = (x) => x * 2;
  let s = 0;
  for (let i = 0; i < n; i++) s += f(i);
  return s;
}`,
    fn: "arrowFn",
    args: [500],
  },
  // BigInt 运算
  {
    name: "bigint-ops",
    src: `function bigintOps(n) {
  let r = 0n;
  for (let i = 0n; i < BigInt(n); i++) {
    r += i;
  }
  return Number(r);
}`,
    fn: "bigintOps",
    args: [100],
  },
  // 对象展开 {...}
  {
    name: "object-spread",
    src: `function objectSpread(n) {
  let s = 0;
  for (let i = 0; i < n; i++) {
    const obj = { ...{ a: i, b: i + 1 } };
    s += obj.a + obj.b;
  }
  return s;
}`,
    fn: "objectSpread",
    args: [500],
  },
  // 数组展开 [...]
  {
    name: "array-spread",
    src: `function arraySpread(n) {
  let s = 0;
  for (let i = 0; i < n; i++) {
    const arr = [...[i, i + 1, i + 2]];
    s += arr[0] + arr[1] + arr[2];
  }
  return s;
}`,
    fn: "arraySpread",
    args: [500],
  },
  // using 显式资源管理
  {
    name: "using-resource",
    src: `function usingResource(n) {
  let s = 0;
  for (let i = 0; i < n; i++) {
    using res = { [Symbol.dispose]() {} };
    s += i;
  }
  return s;
}`,
    fn: "usingResource",
    args: [500],
  },
  // arguments 对象
  {
    name: "arguments-obj",
    src: `function argumentsObj() {
  let s = 0;
  for (let i = 0; i < arguments.length; i++) s += arguments[i];
  return s;
}`,
    fn: "argumentsObj",
    args: [1, 2, 3, 4, 5],
  },
  // 空值合并 ??
  {
    name: "nullish-coalescing",
    src: `function nullishCoalescing(a, b) {
  let s = 0;
  for (let i = 0; i < 100; i++) {
    s += (a ?? b);
  }
  return s;
}`,
    fn: "nullishCoalescing",
    args: [null, 42],
  },
  {
    name: "ir-stack-flow",
    src: `function validateStackFlow(blocks) {
  const depths = new Array(blocks.length);
  const queue = [0];
  depths[0] = 0;
  let max = 0;
  let visited = 0;
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const block = blocks[queue[cursor]];
    let depth = depths[queue[cursor]];
    for (let i = 0; i < block.effects.length; i++) {
      depth += block.effects[i];
      if (depth < 0) throw new Error("stack underflow");
      if (depth > max) max = depth;
    }
    visited++;
    for (let i = 0; i < block.next.length; i++) {
      const target = block.next[i];
      if (depths[target] === undefined) {
        depths[target] = depth;
        queue.push(target);
      } else if (depths[target] !== depth) {
        throw new Error("inconsistent stack");
      }
    }
  }
  return visited * 100 + max;
}`,
    fn: "validateStackFlow",
    args: [
      Array.from({ length: 128 }, (_, i) => ({
        effects: [1, 1, -1, -1],
        next: [i + 1, i + 2].filter((target) => target < 128),
      })),
    ],
    expected: 12802,
  },
];

/** 采样轮数，取中位数以降低噪声。 */
const ROUNDS = 3;
/** 预热时间预算：按时间而非固定次数；若速度仍在提升会继续预热到 3 倍上限。 */
const VM_WARMUP_MS = 80;
const NATIVE_WARMUP_MS = 40;
/** 单轮采样目标时长：所有场景采样窗口接近，噪声不再随执行速度剧烈变化。 */
const VM_SAMPLE_MS = 50;
const NATIVE_SAMPLE_MS = 30;
/** 自适应迭代数上下限；采样轮至少 1200 次，分摊 GC / 分配对短迭代的干扰。 */
const MIN_RUN_ITERS = 16;
const MIN_SAMPLE_ITERS = 1200;
const MAX_RUN_ITERS = 5_000_000;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function scaleIters(elapsed, sampleMs, iters) {
  return clamp(
    Math.ceil((sampleMs / elapsed) * iters),
    MIN_SAMPLE_ITERS,
    MAX_RUN_ITERS,
  );
}

/**
 * 按时间预算预热并自适应采样，最后把耗时折算回名义 RUN_ITERS 次调用。
 *
 * 固定 5000 次迭代时，快场景每轮只有几毫秒、慢场景却要几百毫秒；前者
 * 噪声大、后者拖垮总耗时。这里让每轮采样目标时长一致，快场景多跑迭代，
 * 慢场景少跑迭代；每个采样窗口使用固定迭代数，避免测量途中改变 JIT
 * 热点阈值引入额外波动。
 */
function measureAdaptive(runBatch, warmupMs, sampleMs) {
  // 按批预热：批大小随耗时自适应增长，把 performance.now 调用摊薄到可忽略。
  let batch = MIN_RUN_ITERS;
  let warmupElapsed = 0;
  let lastElapsed = 0;
  let lastBatch = batch;
  let prevPerCall = Infinity;
  let stableBatches = 0;
  const maxWarmupMs = warmupMs * 3;
  while (
    warmupElapsed < warmupMs ||
    (warmupElapsed < maxWarmupMs && stableBatches < 2)
  ) {
    const start = performance.now();
    lastBatch = batch;
    runBatch(batch);
    lastElapsed = performance.now() - start;
    warmupElapsed += lastElapsed;
    if (!(lastElapsed > 0)) {
      batch = Math.min(batch * 4, MAX_RUN_ITERS);
      continue;
    }
    const perCallBatch = lastElapsed / batch;
    // JIT 优化切换期间单批速度会持续提升；连续两批变化 <5% 才认为进入稳态。
    if (warmupElapsed > warmupMs / 4) {
      if (perCallBatch < prevPerCall * 0.95) stableBatches = 0;
      else stableBatches++;
    }
    prevPerCall = perCallBatch;
    // 目标每批约 5ms：太快放大批次，太慢则向初始批次收缩。
    const next = Math.ceil(batch * (5 / lastElapsed));
    batch = clamp(next, MIN_RUN_ITERS, Math.min(MAX_RUN_ITERS, batch * 4));
  }
  const convergedInWarmup = stableBatches >= 2;
  const perCall = lastElapsed / lastBatch;
  let iters = scaleIters(perCall, sampleMs, 1);
  // 预热估算可能包含 JIT 优化切换期；先跑校准轮丢弃并修正迭代数，
  // 未收敛或迭代数变化明显时再确认一轮，避免正式采样窗口过短。
  for (let calibration = 0; calibration < 3; calibration++) {
    const start = performance.now();
    runBatch(iters);
    const elapsed = performance.now() - start;
    if (!(elapsed > 0)) break;
    const next = scaleIters(elapsed, sampleMs, iters);
    const close = Math.abs(next - iters) <= iters * 0.1;
    const floorReached =
      iters === MIN_SAMPLE_ITERS && next === MIN_SAMPLE_ITERS;
    iters = next;
    if (close && (calibration > 0 || convergedInWarmup || floorReached)) {
      break;
    }
  }
  const samples = [];
  // 单轮窗口不足目标一半说明 JIT 在测量途中换档，重新缩放迭代数并丢弃该轮。
  for (
    let attempt = 0;
    samples.length < ROUNDS && attempt < ROUNDS * 3;
    attempt++
  ) {
    const start = performance.now();
    runBatch(iters);
    const elapsed = performance.now() - start;
    if (!(elapsed > 0)) continue;
    if (elapsed < sampleMs * 0.5 && iters < MAX_RUN_ITERS) {
      const next = scaleIters(elapsed, sampleMs, iters);
      if (next > iters) {
        // JIT 升档后速度变了，按旧档位采到的样本作废，避免不同档位混入最小值。
        samples.length = 0;
        iters = next;
        continue;
      }
    }
    // 超过目标两倍说明 JIT 尚未升档或外部抢占，丢弃重采；不要缩小迭代数，
    // 否则速度恢复后窗口又会过短。已到下限时无法再调，直接接受。
    if (elapsed > sampleMs * 2 && iters > MIN_SAMPLE_ITERS) {
      continue;
    }
    samples.push((elapsed / iters) * RUN_ITERS);
  }
  if (samples.length !== ROUNDS) {
    throw new Error(
      `采样不稳定：只取得 ${samples.length}/${ROUNDS} 轮有效样本`,
    );
  }
  // 取最小值：外部调度 / GC 只会让样本变慢，min 更接近稳态性能且噪声更小。
  return { ms: Math.min(...samples), samples, iters };
}

/**
 * 中位绝对偏差（MAD）：衡量采样噪声，比均值/标准差更抗离群点。
 * 基准的短场景（native 仅 0.09ms）vmMs 常波动 10–18%，固定 10% 阈值会误报；
 * 用 MAD 乘一个系数作为噪声带，只有超出它的增长才算真实回退。
 */
function mad(values) {
  if (values.length === 0) return 0;
  const m = median(values);
  const deviations = values.map((v) => Math.abs(v - m));
  return median(deviations);
}

// 门禁参数：绝对下限吸收极短场景的抖动；相对阈值用于稳定场景；
// MAD 倍数把「本轮采样自身的噪声」计入容差。三者取最大值。
// 门禁只抓「大幅回退」，不追求捕捉小幅波动：跨运行实测抖动可达 20–30%，
// 3 轮采样不足以可靠区分 15% 的真实退化与环境噪声。阈值取 30% 是折中——
// 仍能抓住 2× 级别的回退（如错误的指令实现），又不会每次 CI 都误报。
const REGRESSION_ABS_FLOOR_MS = 2;
const REGRESSION_REL = 0.3;
const REGRESSION_REL_SHORT = 0.4; // 基线 < 100ms 的短场景抖动更大
const SHORT_SCENARIO_MS = 100;
const REGRESSION_MAD_MULT = 3;
const SUSPICIOUS_REL = 0.15;

function benchScenario(scenario) {
  const { name, src, fn, args } = scenario;

  // 编译耗时（多轮取中位数）
  let module;
  const compileSamples = [];
  for (let round = 0; round < ROUNDS; round++) {
    const start = performance.now();
    for (let i = 0; i < COMPILE_ITERS; i++) {
      ({ module } = compile(src, { functionName: fn }));
    }
    compileSamples.push((performance.now() - start) / COMPILE_ITERS);
  }
  const compileMs = median(compileSamples);

  // 输出体积
  const { code } = obfuscate(src, { functionName: fn });
  const outputBytes = Buffer.byteLength(code, "utf8");

  // 原生执行（按时间预热 + 自适应采样，结果折算回名义 RUN_ITERS 次调用）
  const nativeFn = new Function(`"use strict";\n${src}\nreturn ${fn};`)();
  const vmFn = new Function(
    "createRuntime",
    `"use strict";\n${code}\nreturn ${fn};`,
  )(createRuntime);
  validateScenario(scenario, nativeFn, vmFn);
  const runNative = (n) => {
    let sink = 0;
    for (let i = 0; i < n; i++) {
      const value = nativeFn(...args);
      sink +=
        typeof value === "number"
          ? value
          : typeof value === "string"
            ? value.length
            : value
              ? 1
              : 0;
    }
    globalThis.__byteveilBenchmarkSink = sink;
  };
  const nativeMeasure = measureAdaptive(
    runNative,
    NATIVE_WARMUP_MS,
    NATIVE_SAMPLE_MS,
  );
  const nativeMs = nativeMeasure.ms;
  const nativeSamples = nativeMeasure.samples;

  // 冷启动：序列化 + 解码 + Runtime 构造。这是 executeFunction 每次调用的
  // 一次性成本，与解释器执行分开统计——短场景里它能占「executeFunction 总耗时」
  // 的 70% 以上，混进 vmMs 会让热路径优化的效果完全失真。
  // 冷启动噪声大且不是 VM 执行成本，只记录、不参与回退门禁。
  const COLD_ITERS = 300;
  const coldSamples = [];
  for (let round = 0; round < ROUNDS; round++) {
    const start = performance.now();
    for (let i = 0; i < COLD_ITERS; i++) createExecutor(module);
    coldSamples.push(((performance.now() - start) / COLD_ITERS) * 1000);
  }
  const coldUs = median(coldSamples);

  // 产物在加载时构造一次 Runtime，计时包含生成的函数包装与参数转换。
  const runVM = (n) => {
    let sink = 0;
    for (let i = 0; i < n; i++) {
      const value = vmFn(...args);
      sink +=
        typeof value === "number"
          ? value
          : typeof value === "string"
            ? value.length
            : value
              ? 1
              : 0;
    }
    globalThis.__byteveilBenchmarkSink = sink;
  };
  const vmMeasure = measureAdaptive(runVM, VM_WARMUP_MS, VM_SAMPLE_MS);
  const vmMs = vmMeasure.ms;
  const vmSamples = vmMeasure.samples;
  const vmMad = mad(vmSamples);

  const slowdown = nativeMs > 0 ? vmMs / nativeMs : 0;

  return {
    name,
    compileMs,
    outputBytes,
    coldUs,
    nativeMs,
    nativeIters: nativeMeasure.iters,
    nativeSamples,
    vmMs,
    vmIters: vmMeasure.iters,
    vmMad,
    vmSamples,
    slowdown,
  };
}

function printResult(r) {
  console.log(
    `  ${r.name.padEnd(24)} ` +
      `compile=${Number(r.compileMs.toFixed(4)).toString().padStart(8)}ms ` +
      `bytes=${String(r.outputBytes).padStart(6)} ` +
      `cold=${Number(r.coldUs.toFixed(2)).toString().padStart(7)}us ` +
      `native=${Number(r.nativeMs.toFixed(3)).toString().padStart(8)}ms ` +
      `vm=${Number(r.vmMs.toFixed(3)).toString().padStart(8)}ms ` +
      `slowdown=${Number(r.slowdown.toFixed(2)).toString().padStart(6)}x`,
  );
}

async function main() {
  const args = process.argv.slice(2);
  const saveIdx = args.indexOf("--save-baseline");
  const checkIdx = args.indexOf("--check-baseline");
  const baselineIdx = args.indexOf("--baseline");
  const saveBaseline = saveIdx >= 0;
  const checkBaseline = checkIdx >= 0;
  if (saveBaseline && checkBaseline) {
    throw new Error("--save-baseline 与 --check-baseline 不能同时使用");
  }
  // 支持 --save-baseline <path> / --check-baseline <path> / --baseline <path>
  const pathIdx =
    saveIdx >= 0 ? saveIdx : checkIdx >= 0 ? checkIdx : baselineIdx;
  const inlinePath = pathIdx >= 0 ? args[pathIdx + 1] : undefined;
  const baselinePath =
    inlinePath && !inlinePath.startsWith("--")
      ? inlinePath
      : "benchmarks/baseline.json";
  let base;
  if (checkBaseline) {
    const fs = await import("node:fs/promises");
    base = JSON.parse(await fs.readFile(baselinePath, "utf8"));
    validateBaseline(
      base,
      BENCH_PROTOCOL_VERSION,
      scenarios.map((s) => s.name),
    );
  }

  // 单场景子进程模式：隔离每个场景的 V8 JIT / IC 状态，避免大套件连续运行时
  // 多态调用点被污染，导致快场景在不同轮次出现成倍波动。
  const scenarioIdx = args.indexOf("--scenario");
  if (scenarioIdx >= 0) {
    const name = args[scenarioIdx + 1];
    const scenario = scenarios.find((s) => s.name === name);
    if (!scenario) {
      console.error(`未知基准场景：${name}`);
      process.exit(1);
    }
    const r = benchScenario(scenario);
    console.log(`${RESULT_PREFIX}${JSON.stringify(r)}`);
    return;
  }

  console.log("Byteveil 性能基准套件\n");
  console.log(
    `  编译迭代: ${COMPILE_ITERS}  名义执行迭代: ${RUN_ITERS}  ` +
      `采样目标: VM ${VM_SAMPLE_MS}ms / Native ${NATIVE_SAMPLE_MS}ms  轮数: ${ROUNDS}\n`,
  );

  const results = [];
  for (const s of scenarios) {
    const child = spawnSync(
      process.execPath,
      [SELF_PATH, "--scenario", s.name],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    if (child.error) {
      console.error(`基准场景 ${s.name} 启动失败：`, child.error.message);
      process.exit(1);
    }
    if (child.status !== 0) {
      console.error(
        `基准场景 ${s.name} 执行失败（exit ${child.status}）：\n${child.stderr}`,
      );
      process.exit(1);
    }
    const line = child.stdout
      .split(/\r?\n/)
      .find((l) => l.startsWith(RESULT_PREFIX));
    if (!line) {
      console.error(`基准场景 ${s.name} 未返回结果：\n${child.stdout}`);
      process.exit(1);
    }
    const r = JSON.parse(line.slice(RESULT_PREFIX.length));
    results.push(r);
    printResult(r);
  }

  if (saveBaseline) {
    const baseline = {
      generatedAt: new Date().toISOString(),
      protocol: BENCH_PROTOCOL_VERSION,
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: cpus()[0]?.model ?? "unknown",
      },
      compileIters: COMPILE_ITERS,
      runIters: RUN_ITERS,
      // 统一收敛精度，避免基线文件出现长尾小数。
      results: results.map((r) => ({
        name: r.name,
        compileMs: Number(r.compileMs.toFixed(4)),
        outputBytes: r.outputBytes,
        coldUs: Number(r.coldUs.toFixed(2)),
        nativeMs: r.nativeMs,
        nativeIters: r.nativeIters,
        nativeSamples: r.nativeSamples,
        vmMs: r.vmMs,
        vmIters: r.vmIters,
        vmMad: r.vmMad,
        vmSamples: r.vmSamples,
        slowdown: r.slowdown,
      })),
    };
    const fs = await import("node:fs/promises");
    await fs.writeFile(baselinePath, JSON.stringify(baseline, null, 2) + "\n");
    console.log(`\n基线已写入：${baselinePath}`);
  }

  if (checkBaseline) {
    console.log(`\n基线比对（${base.generatedAt}）：`);
    let regressed = false;
    let suspicious = 0;
    for (const r of results) {
      const b = base.results.find((x) => x.name === r.name);
      if (!b) continue;
      const compileRatio = r.compileMs / b.compileMs;
      const vmRatio = r.vmMs / b.vmMs;
      const delta = r.vmMs - b.vmMs;

      // 噪声带：本轮 MAD 与基线 MAD 取较大者，避免某一轮偶然的低噪声
      // 把正常抖动误判为回退。旧基线无 vmMad 时用当前 MAD。
      const noise = REGRESSION_MAD_MULT * Math.max(r.vmMad, b.vmMad ?? 0);
      const rel =
        b.vmMs < SHORT_SCENARIO_MS ? REGRESSION_REL_SHORT : REGRESSION_REL;
      const tolerance = Math.max(
        REGRESSION_ABS_FLOOR_MS, // 极短场景的绝对抖动下限
        b.vmMs * rel, // 按场景时长分段的相对阈值
        noise, // 采样噪声带
      );
      // 只增不减：VM 执行时间变慢才算回退（compileMs 微秒级噪声大，不参与）。
      let flag = "";
      if (delta > tolerance) {
        flag = "  [REGRESSION]";
        regressed = true;
      } else if (
        delta > Math.max(REGRESSION_ABS_FLOOR_MS, b.vmMs * SUSPICIOUS_REL)
      ) {
        flag = "  [suspicious]";
        suspicious++;
      }
      const bCold =
        b.coldUs !== undefined
          ? ` cold x${(r.coldUs / b.coldUs).toFixed(2)}`
          : "";
      console.log(
        `  ${r.name.padEnd(24)} compile x${compileRatio.toFixed(2)} ` +
          `vm x${vmRatio.toFixed(2)} (tol ${tolerance.toFixed(1)}ms)` +
          `${bCold}${flag}`,
      );
    }
    if (suspicious > 0) {
      console.log(
        `\n${suspicious} 个场景落在噪声带内（suspicious），未判为回退。`,
      );
    }
    if (regressed) {
      console.error("\n检测到性能回退（超出噪声带）。");
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
