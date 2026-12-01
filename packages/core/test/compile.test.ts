import { describe, expect, it } from "vitest";

import { compile, executeFunction, makeVMFunction } from "@byteveil/core";

// 通过 new Function 提取原生函数，用于差分对比。
function native(source: string, name: string): (...args: unknown[]) => unknown {
  return new Function(`${source}\nreturn ${name};`)() as (
    ...args: unknown[]
  ) => unknown;
}

function runVM(
  source: string,
  name: string,
  args: unknown[],
  globalObject?: object,
): unknown {
  const { module } = compile(source, { functionName: name });
  return executeFunction(module, 0, { args, globalObject });
}

describe("M2 差分：算术 / 比较", () => {
  const src = `
    function add(a, b) { return a + b; }
    function sub(a, b) { return a - b; }
    function mul(a, b) { return a * b; }
    function div(a, b) { return a / b; }
    function mod(a, b) { return a % b; }
    function lt(a, b) { return a < b; }
    function gte(a, b) { return a >= b; }
    function eq(a, b) { return a == b; }
  `;

  const pairs: Array<[number, number]> = [
    [2, 3],
    [-5, 5],
    [0, 0],
    [1.5, 2.25],
    [7, 2],
  ];

  it("逐个函数与原生结果一致", () => {
    for (const [a, b] of pairs) {
      expect(runVM(src, "add", [a, b])).toBe(native(src, "add")(a, b));
      expect(runVM(src, "sub", [a, b])).toBe(native(src, "sub")(a, b));
      expect(runVM(src, "mul", [a, b])).toBe(native(src, "mul")(a, b));
      expect(runVM(src, "div", [a, b])).toBe(native(src, "div")(a, b));
      expect(runVM(src, "mod", [a, b])).toBe(native(src, "mod")(a, b));
      expect(runVM(src, "lt", [a, b])).toBe(native(src, "lt")(a, b));
      expect(runVM(src, "gte", [a, b])).toBe(native(src, "gte")(a, b));
      expect(runVM(src, "eq", [a, b])).toBe(native(src, "eq")(a, b));
    }
  });
});

describe("M2 差分：控制流", () => {
  it("if / else", () => {
    const src = `function max(a, b) { if (a > b) { return a; } return b; }`;
    for (const [a, b] of [
      [1, 2],
      [2, 1],
      [3, 3],
    ]) {
      expect(runVM(src, "max", [a, b])).toBe(native(src, "max")(a, b));
    }
  });

  it("for 循环累加", () => {
    const src = `function sumTo(n) { let s = 0; for (let i = 1; i <= n; i++) { s += i; } return s; }`;
    for (const n of [0, 1, 5, 10]) {
      expect(runVM(src, "sumTo", [n])).toBe(native(src, "sumTo")(n));
    }
  });

  it("while 循环", () => {
    const src = `function loopSum(n) { let s = 0; let i = 0; while (i < n) { s += i; i++; } return s; }`;
    for (const n of [0, 3, 7]) {
      expect(runVM(src, "loopSum", [n])).toBe(native(src, "loopSum")(n));
    }
  });

  it("三元表达式", () => {
    const src = `function maxT(a, b) { return a > b ? a : b; }`;
    for (const [a, b] of [
      [1, 2],
      [5, 4],
    ]) {
      expect(runVM(src, "maxT", [a, b])).toBe(native(src, "maxT")(a, b));
    }
  });

  it("递归（VM 内部函数调用）", () => {
    const src = `function factorial(n) { if (n <= 1) { return 1; } return n * factorial(n - 1); }`;
    for (const n of [0, 1, 5, 6]) {
      const globalObject = { factorial: makeVMFunction(0) };
      expect(runVM(src, "factorial", [n], globalObject)).toBe(
        native(src, "factorial")(n),
      );
    }
  });
});

describe("M2 差分：逻辑 / 字符串 / 成员", () => {
  it("&& 与 || 的短路返回值", () => {
    const andSrc = `function land(a, b) { return a && b; }`;
    const orSrc = `function lor(a, b) { return a || b; }`;
    for (const [a, b] of [
      [0, 5],
      [3, 5],
      [3, 0],
    ]) {
      expect(runVM(andSrc, "land", [a, b])).toBe(native(andSrc, "land")(a, b));
      expect(runVM(orSrc, "lor", [a, b])).toBe(native(orSrc, "lor")(a, b));
    }
  });

  it("字符串拼接", () => {
    const src = `function greet(name) { return "hi " + name; }`;
    expect(runVM(src, "greet", ["bob"])).toBe(native(src, "greet")("bob"));
  });

  it("成员读取", () => {
    const src = `function getX(o) { return o.x; }`;
    expect(runVM(src, "getX", [{ x: 7 }])).toBe(7);
  });
});

describe("M2：不支持语法应报错", () => {
  it("支持默认参数", () => {
    const src = `function f(a, b = 10) { return a + b; }`;
    expect(runVM(src, "f", [5])).toBe(15);
    expect(runVM(src, "f", [5, 1])).toBe(6);
  });

  it("表达式体箭头函数被拒绝", () => {
    expect(() => compile(`const f = (a) => a + 1;`)).toThrow(/块体/);
  });
});
