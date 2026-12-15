import { describe, expect, it } from "vitest";

import { native, runVMAsync } from "./helpers.js";

describe("for await...of（含同步可迭代回退）", () => {
  it("数组（同步可迭代）", async () => {
    const src = `
      async function f() {
        var a = []; for await (const v of [1, 2, 3]) a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("字符串（同步可迭代）", async () => {
    const src = `
      async function f() {
        var a = []; for await (const v of "abc") a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("Set（同步可迭代）", async () => {
    const src = `
      async function f() {
        var a = []; for await (const v of new Set([1, 2, 2, 3])) a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("同步生成器", async () => {
    const src = `
      async function f() {
        function* g() { yield 1; yield 2; }
        var a = []; for await (const v of g()) a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("异步生成器（asyncIterator 优先）", async () => {
    const src = `
      async function f() {
        async function* g() { yield 1; yield 2; }
        var a = []; for await (const v of g()) a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("Map 解构", async () => {
    const src = `
      async function f() {
        var a = []; for await (const [k, v] of new Map([["a", 1]])) a.push(k + v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("asyncIterator 优先于 iterator", async () => {
    const src = `
      async function f() {
        var o = {
          [Symbol.iterator]() { var i = 0; return { next: () => ({ value: "sync" + (i++), done: i > 1 }) }; },
          [Symbol.asyncIterator]() { var i = 0; return { next: async () => ({ value: "async" + (i++), done: i > 1 }) }; },
        };
        var a = []; for await (const v of o) a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("同步可迭代的 Promise 值被 await", async () => {
    const src = `
      async function f() {
        var a = []; for await (const v of [Promise.resolve(1), Promise.resolve(2)]) a.push(v); return a;
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("AsyncFromSyncIterator 只取一次 next 且解包 value", async () => {
    const src = `
      async function f() {
        var n = 0;
        var it = { next: function(){ n++; return { value: Promise.resolve(n), done: n > 2 }; } };
        var a = [];
        for await (const v of { [Symbol.iterator]: function(){ return it; } }) a.push(v);
        return [n, a];
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });

  it("AsyncFromSyncIterator 的 done 按 ToBoolean 判定", async () => {
    const src = `
      async function f() {
        var n = 0;
        var it = {
          [Symbol.iterator]() {
            return {
              next() {
                if (n++ > 5) throw new Error("too many");
                if (n === 1) return { value: 1, done: 0 };
                return { value: 2, done: 1 };
              }
            };
          }
        };
        var out = [];
        for await (var v of it) out.push(v);
        return out.join(",");
      }`;
    expect(await runVMAsync(src, "f")).toEqual(await native(src, "f"));
  });

  it("AsyncFromSyncIterator 先同步读 done 再读 value", async () => {
    const src = `
      async function f() {
        var order = [];
        var it = {
          [Symbol.iterator]() {
            return {
              next() {
                return {
                  get done() { order.push("done"); return true; },
                  get value() {
                    order.push("value");
                    return Promise.resolve().then(function () { order.push("settled"); return 1; });
                  }
                };
              }
            };
          }
        };
        for await (var v of it) {}
        return order.join(",");
      }`;
    await expect(runVMAsync(src, "f")).resolves.toEqual(await native(src, "f"));
  });
});
