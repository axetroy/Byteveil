/**
 * 寄存器式 VM 基准。
 *
 * 用法：node benchmarks/vm-bench.mjs
 * 先运行 `pnpm --filter @byteveil/core build` 生成 dist。
 */
import { compile } from "../packages/core/dist/index.js";
import {
  compileRegisterIR,
  executeRegModule,
} from "../packages/core/dist/advanced.js";

const scenarios = [
  {
    name: "arithmetic-sum",
    source: `function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }`,
    args: [100],
  },
  {
    name: "recursive-fib",
    source: `function f(n) { return n < 2 ? n : f(n - 1) + f(n - 2); }`,
    args: [10],
  },
  {
    name: "object-property-access",
    source: `function f(o) { let s = 0; for (let i = 0; i < 100; i++) s += o.x; return s; }`,
    args: [{ x: 3 }],
  },
];

const runIters = 300;

function nativeFn(source) {
  return new Function(`${source}\nreturn f;`)();
}

function time(fn) {
  const start = performance.now();
  for (let i = 0; i < runIters; i++) fn();
  return performance.now() - start;
}

for (const scenario of scenarios) {
  const { ir } = compile(scenario.source);
  const mod = compileRegisterIR(ir);
  const native = nativeFn(scenario.source);
  // 预热
  for (let i = 0; i < 20; i++) {
    native(...scenario.args);
    executeRegModule(mod, 0, scenario.args);
  }
  const nativeMs = Math.min(
    time(() => native(...scenario.args)),
    time(() => native(...scenario.args)),
  );
  const vmMs = Math.min(
    time(() => executeRegModule(mod, 0, scenario.args)),
    time(() => executeRegModule(mod, 0, scenario.args)),
  );
  console.log(
    `${scenario.name.padEnd(24)} native=${nativeMs.toFixed(3)}ms vm=${vmMs.toFixed(3)}ms slowdown=${(vmMs / nativeMs).toFixed(2)}x`,
  );
}
