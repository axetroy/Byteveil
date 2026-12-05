import { describe, it } from "vitest";

import { expectVMAsync } from "./helpers.js";

describe("async / await", () => {
  it("async 函数返回 Promise", async () => {
    const src = `async function f(x) { return x + 1; }`;
    await expectVMAsync(src, "f", 2, [1]);
  });

  it("await 宿主 Promise", async () => {
    const src = `async function f() { var v = await Promise.resolve(5); return v + 1; }`;
    await expectVMAsync(src, "f", 6);
  });

  it("await 异步 VM 函数（嵌套）", async () => {
    const src = `
      async function f() {
        async function g(x) { return x * 2; }
        return await g(5);
      }`;
    await expectVMAsync(src, "f", 10);
  });

  it("try/catch 捕获 await 拒绝", async () => {
    const src = `
      async function f() {
        try { await Promise.reject("e"); } catch (e) { return "caught"; }
        return "no";
      }`;
    await expectVMAsync(src, "f", "caught");
  });

  it("async 函数顺序执行多个 await", async () => {
    const src = `
      async function f() {
        var a = await Promise.resolve(1);
        var b = await Promise.resolve(2);
        return a + b;
      }`;
    await expectVMAsync(src, "f", 3);
  });
});
