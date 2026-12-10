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

function benchScenario(scenario) {
  const { name, src, fn, args } = scenario;

  // 编译耗时
  let start = performance.now();
  let module;
  for (let i = 0; i < COMPILE_ITERS; i++) {
    ({ module } = compile(src, { functionName: fn }));
  }
  const compileMs = (performance.now() - start) / COMPILE_ITERS;

  // 输出体积
  const { code } = obfuscate(src, { functionName: fn });
  const outputBytes = code.length;

  // 原生执行耗时
  const nativeFn = new Function(`${src}\nreturn ${fn};`)();
  start = performance.now();
  for (let i = 0; i < RUN_ITERS; i++) nativeFn(...args);
  const nativeMs = performance.now() - start;

  // VM 执行耗时
  start = performance.now();
  for (let i = 0; i < RUN_ITERS; i++) {
    executeFunction(module, 0, { args });
  }
  const vmMs = performance.now() - start;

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
      results: results.map((r) => ({
        name: r.name,
        compileMs: r.compileMs,
        outputBytes: r.outputBytes,
        nativeMs: r.nativeMs,
        vmMs: r.vmMs,
        slowdown: r.slowdown,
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
        const flag =
          compileRatio > 1.1 || vmRatio > 1.1 ? "  [REGRESSION]" : "";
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
