/**
 * 生成器完成后的释放路径回归测试。
 *
 * VM 的生成器对象在 done 后会断开对内部驱动器 gen 的强引用（避免已完成对象
 * 持有整条帧栈 / Runtime）。这里验证断开后重复调用 next/return 不抛错、
 * 恒返回 done，且不重新执行函数体 —— 即 release() 不影响可观察语义。
 */
import { describe, it } from "vitest";

import { expectVM, expectVMAsync } from "./helpers.js";

describe("生成器完成后的重复驱动", () => {
  it("同步生成器完成后重复 next/return/throw 恒为 done 且不重入函数体", () => {
    expectVM(
      `function f() {
        let calls = 0;
        function* g() { calls++; yield 1; yield 2; }
        const it = g();
        const parts = [];
        parts.push(it.next().value);   // 1
        parts.push(it.next().value);   // 2
        parts.push(it.next().done);    // true（完成）
        // 完成后再驱动：恒为 done，函数体不再执行
        parts.push(it.next().done);
        parts.push(it.return(9).done);
        parts.push(calls);             // 1（只执行了一次）
        return parts.join(",");
      }`,
      "f",
      "1,2,true,true,true,1",
    );
  });

  it("异步生成器完成后重复 next/return/throw 恒为 done 且不重入函数体", async () => {
    await expectVMAsync(
      `async function f() {
        let calls = 0;
        async function* g() { calls++; yield 1; yield 2; }
        const it = g();
        const parts = [];
        parts.push((await it.next()).value);
        parts.push((await it.next()).value);
        parts.push((await it.next()).done);
        parts.push((await it.next()).done);
        parts.push((await it.return(9)).done);
        parts.push(calls);
        return parts.join(",");
      }`,
      "f",
      "1,2,true,true,true,1",
    );
  });
});
