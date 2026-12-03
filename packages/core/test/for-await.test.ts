import { describe, expect, it } from "vitest";

import { native, runVMAsync } from "./helpers.js";

/** 对比 async 入口：两侧都等待 Promise settle。 */
async function compareAsync(
  src: string,
  name = "f",
  args: unknown[] = [],
): Promise<void> {
  expect(await runVMAsync(src, name, args)).toEqual(
    await native(src, name, args),
  );
}

describe("异步迭代：for await...of", () => {
  it("VM 内 async 生成器求和", () => {
    const src = [
      "async function f() {",
      "  async function* g() { yield 1; yield 2; yield 3; }",
      "  var s = 0;",
      "  for await (const v of g()) s += v;",
      "  return s;",
      "}",
    ].join("\n");
    return compareAsync(src);
  });

  it("for await 带 break", () => {
    const src = [
      "async function f() {",
      "  async function* g() { for (var i = 0; ; i++) yield i; }",
      "  var s = 0;",
      "  for await (const v of g()) { if (v >= 3) break; s += v; }",
      "  return s;",
      "}",
    ].join("\n");
    return compareAsync(src);
  });

  it("for await 带参数生成器", () => {
    const src = [
      "async function f(n) {",
      "  async function* g() { for (var i = 0; i < n; i++) yield i * 2; }",
      "  var s = 0;",
      "  for await (const v of g()) s += v;",
      "  return s;",
      "}",
    ].join("\n");
    return compareAsync(src, "f", [5]);
  });

  it("for await 解构绑定", () => {
    const src = [
      "async function f() {",
      "  async function* g() { yield [1, 2]; yield [3, 4]; }",
      "  var s = 0;",
      "  for await (const [a, b] of g()) s += a + b;",
      "  return s;",
      "}",
    ].join("\n");
    return compareAsync(src);
  });

  it("宿主可重复 async 可迭代对象", async () => {
    // 可重复：每次 [Symbol.asyncIterator]() 返回全新迭代器，VM 与 native 各消费一次。
    const src = [
      "async function f(iter) {",
      "  var s = 0;",
      "  for await (const v of iter) s += v * 10;",
      "  return s;",
      "}",
    ].join("\n");
    const make = (): unknown => ({
      [Symbol.asyncIterator]() {
        let i = 0;
        return {
          next() {
            i += 1;
            return i <= 3
              ? Promise.resolve({ value: i, done: false })
              : Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    });
    const vmResult = await runVMAsync(src, "f", [make()]);
    const nativeResult = await native(src, "f", [make()]);
    expect(vmResult).toBe(nativeResult);
  });
});
