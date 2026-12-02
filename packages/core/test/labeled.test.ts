import { describe, expect, it } from "vitest";

import { compile, executeFunction } from "@byteveil/core";

function native(source: string, name: string): (...args: unknown[]) => unknown {
  return new Function(`${source}\nreturn ${name};`)() as (
    ...args: unknown[]
  ) => unknown;
}

function runVM(source: string, name: string, args: unknown[] = []): unknown {
  const { module } = compile(source, { functionName: name });
  return executeFunction(module, 0, { args });
}

describe("M4：标签语句 / break label / continue label", () => {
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
      expect(runVM(src, "f", [n])).toBe(native(src, "f")(n));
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
      expect(runVM(src, "f", [n])).toBe(native(src, "f")(n));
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
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("continue 到非循环标签被拒绝", () => {
    // Acorn 会在解析期拒绝非法 continue，这里断言会抛错即可。
    expect(() => compile(`function f(){ blk: { continue blk; } }`)).toThrow();
  });

  it("未定义标签被拒绝", () => {
    expect(() => compile(`function f(){ break nope; }`)).toThrow();
  });
});
