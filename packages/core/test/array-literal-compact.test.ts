import { describe, expect, it } from "vitest";

import {
  compile,
  decodeRegModuleBinary,
  encodeRegModuleBinary,
  ROP,
} from "@byteveil/core";

import { expectVM, runVM, runVMAsync, native } from "./helpers.js";

describe("稠密数组字面量紧凑编码", () => {
  it("元素不进入常量池，索引常量被消除", () => {
    const src = `function f(){ return ["a","b","c"].length; }`;
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    // 元素不额外写入 0/1/2 三个索引常量；函数名存在函数表而不是常量池。
    expect(module.constants).toEqual(["a", "b", "c", "length"]);
    expect(module.functions[0]!.code.length).toBeLessThan(60);
    expect(Array.from(module.functions[0]!.code)).toContain(ROP.MAKE_ARRAY);
    expect(decodeRegModuleBinary(encodeRegModuleBinary(module))).toEqual(
      decodeRegModuleBinary(
        encodeRegModuleBinary(
          compile(src, { functionName: "f", sourceType: "script" }).module,
        ),
      ),
    );
  });

  it("大数组字面量体积显著下降", () => {
    const src = `function f(){ return [${Array.from(
      { length: 300 },
      (_, i) => `"k${i}"`,
    ).join(",")}].length; }`;
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    // 只保留元素值与 length 常量，不写入索引数字；函数名存在函数表。
    expect(module.constants.length).toBe(301);
    expect(module.functions[0]!.code.length).toBeLessThan(3200);
  });

  it("空数组与显式 undefined", () => {
    expectVM(`function f(){ return [[], [undefined]].length; }`, "f", 2);
    expectVM(`function f(){ var a = [undefined]; return 0 in a; }`, "f", true);
  });

  it("求值顺序从左到右", () => {
    const src = `
      function f(){
        var log = [];
        function mark(x){ log.push(x); return x; }
        var a = [mark(1), mark(2), mark(3)];
        return log.join(",") + ":" + a.join(",");
      }`;
    expectVM(src, "f", "1,2,3:1,2,3");
  });

  it("元素含 await / yield 时栈跨挂起保持", async () => {
    const asyncSrc = `
      async function f(){
        async function g(x){ return x; }
        return [await g(1), await g(2)];
      }`;
    expect(await runVMAsync(asyncSrc, "f")).toEqual([1, 2]);

    const genSrc = `
      function f(){
        function* g(){ var a = [1, yield 2, 3]; return a; }
        var it = g(); var a = it.next(); var b = it.next(9);
        return [a.value, b.value, b.done];
      }`;
    expectVM(genSrc, "f", [2, [1, 9, 3], true]);
  });

  it("嵌套数组", () => {
    expectVM(`function f(){ return [[1,2],[3,[4]]]; }`, "f", [
      [1, 2],
      [3, [4]],
    ]);
  });

  it("元素写入自有属性，不触发 Array.prototype 上的 setter", () => {
    // 污染放在函数体内：必须先完成编译，否则 Acorn 自身的数组写入会触发 setter。
    const src = `
      function f(){
        try {
          Object.defineProperty(Array.prototype, "0", {
            set: function(){ throw new Error("Array.prototype setter 不应被调用"); },
            configurable: true
          });
          return [7,8];
        } finally {
          delete Array.prototype[0];
        }
      }`;
    expectVM(src, "f", [7, 8]);
  });

  it("空位仍保留真实空洞", () => {
    expectVM(
      `function f(){ var a = [1, , 3]; return [0 in a, 1 in a, 2 in a]; }`,
      "f",
      [true, false, true],
    );
  });

  it("展开元素仍走原路径", () => {
    const src = `function f(xs){ return [0, ...xs, 3]; }`;
    expect(runVM(src, "f", [[1, 2]])).toEqual(native(src, "f", [[1, 2]]));
  });
});
