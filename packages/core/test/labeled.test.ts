import { describe, expect, it } from "vitest";

import { native, runVM, expectVM } from "./helpers.js";
import { compile } from "@byteveil/core";

describe("标签语句 / break label / continue label", () => {
  it("break label 跳出外层循环", () => {
    const src = `
      function f(n) {
        var s = 0;
        outer: for (var i = 0; i < n; i++) {
          for (var j = 0; j < n; j++) {
            if (i === 2) break outer;
            s += 1;
          }
        }
        return s;
      }`;
    for (const n of [0, 2, 5]) {
      expect(runVM(src, "f", [n])).toBe(native(src, "f", [n]));
    }
  });

  it("continue label 跳到外层循环下一轮", () => {
    const src = `
      function f(n) {
        var s = 0;
        outer: for (var i = 0; i < n; i++) {
          for (var j = 0; j < n; j++) {
            if (j === 1) continue outer;
            s += i;
          }
        }
        return s;
      }`;
    for (const n of [0, 3, 5]) {
      expect(runVM(src, "f", [n])).toBe(native(src, "f", [n]));
    }
  });

  it("带标签的块 + break label", () => {
    const src = `
      function f() {
        var x = 0;
        blk: {
          x = 1;
          break blk;
          x = 2;
        }
        return x;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("continue 到非循环标签被拒绝", () => {
    // Acorn 会在解析期拒绝非法 continue，这里断言会抛错即可。
    expect(() => compile(`function f(){ blk: { continue blk; } }`)).toThrow();
  });

  it("未定义标签被拒绝", () => {
    expect(() => compile(`function f(){ break nope; }`)).toThrow();
  });

  it("嵌套循环 + 标签 break/continue", () => {
    const src = `
      function f() {
        var r = [];
        outer: for (var i = 0; i < 3; i++) {
          for (var j = 0; j < 3; j++) {
            if (j == 1) continue outer;
            if (i == 2) break outer;
            r.push(i + "" + j);
          }
        }
        return r;
      }`;
    expectVM(src, "f", ["00", "10"]);
  });

  it("do-while + continue", () => {
    const src = `
      function f() {
        var i = 0, s = 0;
        do { i++; if (i < 3) continue; s += i; } while (i < 5);
        return s;
      }`;
    expectVM(src, "f", 12);
  });
});
