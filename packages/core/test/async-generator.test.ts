import { describe, expect, it } from "vitest";

import { native, runVMAsync } from "./helpers.js";

describe("异步生成器 async function*（含内层 await）", () => {
  it("基本 yield", async () => {
    const src = `
      async function f() {
        async function* g() { yield 1; yield 2; }
        var a = []; for await (const v of g()) a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("内层 await 后 yield", async () => {
    const src = `
      async function f() {
        async function* g() { await Promise.resolve(); yield 1; }
        var a = []; for await (const v of g()) a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("await 位于 yield 之间", async () => {
    const src = `
      async function f() {
        async function* g() { yield 1; await new Promise(r => setTimeout(r, 1)); yield 2; }
        var a = []; for await (const v of g()) a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("await 的返回值参与 yield", async () => {
    const src = `
      async function f() {
        async function* g() { var x = await Promise.resolve(42); yield x; }
        var a = []; for await (const v of g()) a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("手动 next 驱动（await 后产出）", async () => {
    const src = `
      async function f() {
        async function* g() { await Promise.resolve(); yield 1; }
        var it = g(); var r1 = await it.next(); var r2 = await it.next();
        return [r1.value, r1.done, r2.done];
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("多个 await 连续", async () => {
    const src = `
      async function f() {
        async function* g() { await Promise.resolve(1); await Promise.resolve(2); yield 3; }
        var a = []; for await (const v of g()) a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("参数解构错误在调用时抛出", async () => {
    const src = `
      async function f() {
        async function* g([[x]]) {}
        try { g([null]); return 'no-throw'; }
        catch (e) { return e instanceof TypeError; }
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("参数解构在 prologue 完成后再恢复 body", async () => {
    const src = `
      async function f() {
        async function* g([[x]]) { yield x; }
        var it = g([['ok']]);
        var r = await it.next();
        return r.value;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });
});
