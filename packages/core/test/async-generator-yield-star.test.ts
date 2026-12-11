import { describe, it } from "vitest";

import { expectVMAsync } from "./helpers.js";

describe("异步生成器 yield* 迭代器协议", () => {
  it("委托给异步生成器", async () => {
    const src = `
      async function f() {
        async function* inner() { yield 1; yield 2; }
        async function* outer() { yield* inner(); }
        const out = [];
        for await (const v of outer()) out.push(v);
        return out;
      }`;
    await expectVMAsync(src, "f", [1, 2]);
  });

  it("有 Symbol.asyncIterator 时不触发 Symbol.iterator", async () => {
    const src = `
      async function f() {
        const obj = {
          get [Symbol.iterator]() { throw new Error("sync iterator used"); },
          async *[Symbol.asyncIterator]() { yield 7; },
        };
        async function* outer() { yield* obj; }
        const out = [];
        for await (const v of outer()) out.push(v);
        return out;
      }`;
    await expectVMAsync(src, "f", [7]);
  });

  it("没有 Symbol.asyncIterator 时回退到同步迭代器", async () => {
    const src = `
      async function f() {
        const obj = { *[Symbol.iterator]() { yield 3; } };
        async function* outer() { yield* obj; }
        const out = [];
        for await (const v of outer()) out.push(v);
        return out;
      }`;
    await expectVMAsync(src, "f", [3]);
  });
});
