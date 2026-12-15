/**
 * Byteveil 性能基准（M5）。
 *
 * 测量：编译耗时、输出体积、VM 与原生执行耗时比。运行前需先 `pnpm run build`。
 */

import { compile, obfuscate } from "../packages/core/dist/index.js";
import { createExecutor } from "../packages/core/dist/advanced.js";

const src = `function sum(n) { let s = 0; for (let i = 0; i < n; i++) { s += i; } return s; }`;
const COMPILE_ITERS = 200;
const RUN_ITERS = 2000;
const ARG = 1000;

// 编译耗时
let start = performance.now();
for (let i = 0; i < COMPILE_ITERS; i++) compile(src, { functionName: "sum" });
const compileMs = (performance.now() - start) / COMPILE_ITERS;

// 输出体积
const { code } = obfuscate(src);

// 执行耗时对比
const { module } = compile(src, { functionName: "sum" });
const native = new Function(`${src}\nreturn sum;`)();

start = performance.now();
for (let i = 0; i < RUN_ITERS; i++) native(ARG);
const nativeMs = performance.now() - start;

// 用执行器复用同一个运行时：测的是 VM 执行成本，而不是「序列化 + 建运行时」。
const executor = createExecutor(module);
start = performance.now();
for (let i = 0; i < RUN_ITERS; i++) executor.call(0, [ARG]);
const vmMs = performance.now() - start;

console.log(
  JSON.stringify(
    {
      compileMs: Number(compileMs.toFixed(4)),
      outputBytes: code.length,
      nativeMs: Number(nativeMs.toFixed(3)),
      vmMs: Number(vmMs.toFixed(3)),
      slowdown: Number((vmMs / nativeMs).toFixed(2)),
    },
    null,
    2,
  ),
);
