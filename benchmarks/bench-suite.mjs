/**
 * Byteveil 多场景性能基准套件（M5）。
 *
 * 测量：
 * - 编译耗时（per function）
 * - 输出体积（bytes）
 * - VM 与原生执行耗时对比（ms / iter）
 * - VM 减速倍数（VM / Native）
 *
 * 运行：`node benchmarks/bench-suite.mjs`
 * 前置：`pnpm run build`
 *
 * 结果可保存到 `benchmarks/baseline.json`，供后续 CI 比较性能回退。
 * 使用 `--save-baseline` 参数写入基线；使用 `--check-baseline` 对比基线。
 */

import {
  compile,
  obfuscate,
  executeFunction,
} from "../packages/core/dist/index.js";

const COMPILE_ITERS = 100;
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
];

/** 预热迭代（不计时），让 JIT 与 GC 进入稳态。 */
const WARMUP_ITERS = 200;
/** 采样轮数，取中位数以降低噪声。 */
const ROUNDS = 3;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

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
  const outputBytes = code.length;

  // 原生执行（预热 + 多轮取中位数）
  const nativeFn = new Function(`${src}\nreturn ${fn};`)();
  for (let i = 0; i < WARMUP_ITERS; i++) nativeFn(...args);
  const nativeSamples = [];
  for (let round = 0; round < ROUNDS; round++) {
    const start = performance.now();
    for (let i = 0; i < RUN_ITERS; i++) nativeFn(...args);
    nativeSamples.push(performance.now() - start);
  }
  const nativeMs = median(nativeSamples);

  // VM 执行（预热 + 多轮取中位数）
  for (let i = 0; i < WARMUP_ITERS; i++) {
    executeFunction(module, 0, { args });
  }
  const vmSamples = [];
  for (let round = 0; round < ROUNDS; round++) {
    const start = performance.now();
    for (let i = 0; i < RUN_ITERS; i++) {
      executeFunction(module, 0, { args });
    }
    vmSamples.push(performance.now() - start);
  }
  const vmMs = median(vmSamples);

  const slowdown = nativeMs > 0 ? vmMs / nativeMs : 0;

  return {
    name,
    compileMs,
    outputBytes,
    nativeMs,
    vmMs,
    slowdown,
  };
}

function printResult(r) {
  console.log(
    `  ${r.name.padEnd(24)} ` +
      `compile=${Number(r.compileMs.toFixed(4)).toString().padStart(8)}ms ` +
      `bytes=${String(r.outputBytes).padStart(6)} ` +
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
  // 支持 --save-baseline <path> / --check-baseline <path> / --baseline <path>
  const pathIdx = saveIdx >= 0 ? saveIdx : checkIdx >= 0 ? checkIdx : baselineIdx;
  const inlinePath = pathIdx >= 0 ? args[pathIdx + 1] : undefined;
  const baselinePath =
    inlinePath && !inlinePath.startsWith("--")
      ? inlinePath
      : "benchmarks/baseline.json";

  console.log("Byteveil 性能基准套件\n");
  console.log(
    `  编译迭代: ${COMPILE_ITERS}  执行迭代: ${RUN_ITERS}\n`,
  );

  const results = [];
  for (const s of scenarios) {
    const r = benchScenario(s);
    results.push(r);
    printResult(r);
  }

  const totalNative = results.reduce((a, b) => a + b.nativeMs, 0);
  const totalVM = results.reduce((a, b) => a + b.vmMs, 0);
  console.log(
    `\n  总计: native=${Number(totalNative.toFixed(3)).toString().padStart(8)}ms ` +
      `vm=${Number(totalVM.toFixed(3)).toString().padStart(8)}ms ` +
      `slowdown=${Number((totalVM / totalNative).toFixed(2)).toString().padStart(6)}x`,
  );

  if (saveBaseline) {
    const baseline = {
      generatedAt: new Date().toISOString(),
      compileIters: COMPILE_ITERS,
      runIters: RUN_ITERS,
      // 统一收敛精度，避免基线文件出现长尾小数。
      results: results.map((r) => ({
        name: r.name,
        compileMs: Number(r.compileMs.toFixed(4)),
        outputBytes: r.outputBytes,
        nativeMs: Number(r.nativeMs.toFixed(3)),
        vmMs: Number(r.vmMs.toFixed(3)),
        slowdown: Number(r.slowdown.toFixed(2)),
      })),
    };
    const fs = await import("node:fs/promises");
    await fs.writeFile(
      baselinePath,
      JSON.stringify(baseline, null, 2) + "\n",
    );
    console.log(`\n基线已写入：${baselinePath}`);
  }

  if (checkBaseline) {
    try {
      const fs = await import("node:fs/promises");
      const raw = await fs.readFile(baselinePath, "utf8");
      const base = JSON.parse(raw);
      console.log(`\n基线比对（${base.generatedAt}）：`);
      let regressed = false;
      for (const r of results) {
        const b = base.results.find((x) => x.name === r.name);
        if (!b) continue;
        const compileRatio = r.compileMs / b.compileMs;
        const vmRatio = r.vmMs / b.vmMs;
        // 仅对 VM 执行时间判定回退（compileMs 微秒级测量噪声大）。
        const flag = vmRatio > 1.1 ? "  [REGRESSION]" : "";
        if (flag) regressed = true;
        console.log(
          `  ${r.name.padEnd(24)} compile x${compileRatio.toFixed(2)} ` +
            `vm x${vmRatio.toFixed(2)}${flag}`,
        );
      }
      if (regressed) {
        console.error("\n检测到性能回退。");
        process.exit(1);
      }
    } catch {
      console.warn(`\n基线文件不存在：${baselinePath}，跳过比对。`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
