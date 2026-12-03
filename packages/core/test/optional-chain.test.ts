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

function compare(src: string, name: string, args: unknown[] = []): void {
  expect(runVM(src, name, args)).toEqual(native(src, name)(...args));
}

describe("ES2020：可选链 ?.", () => {
  it("对象属性访问", () => {
    compare(`function f(o) { return o?.a; }`, "f", [{ a: 1 }]);
    compare(`function f(o) { return o?.a; }`, "f", [null]);
    compare(`function f(o) { return o?.a; }`, "f", [undefined]);
  });

  it("计算属性", () => {
    compare(`function f(o, k) { return o?.[k]; }`, "f", [{ x: 2 }, "x"]);
    compare(`function f(o, k) { return o?.[k]; }`, "f", [null, "x"]);
  });

  it("方法调用与 this", () => {
    const src = `function f(o) { return o?.m(2); }`;
    const obj = {
      v: 3,
      m(x: number) {
        return this.v + x;
      },
    };
    compare(src, "f", [obj]);
    compare(src, "f", [null]);
  });

  it("函数可选调用", () => {
    compare(`function f(g) { return g?.(1); }`, "f", [(x: number) => x + 1]);
    compare(`function f(g) { return g?.(1); }`, "f", [null]);
  });

  it("链式短路：后续环节不求值", () => {
    const src = `function f(o) { var n = 0; var r = o?.a.b; return [r, n]; }`;
    expect(runVM(src, "f", [null])).toEqual([undefined, 0]);
  });

  it("null 后继续访问会抛错", () => {
    const src = `function f(o) { return o?.a.b; }`;
    expect(() => runVM(src, "f", [{ a: null }])).toThrow();
  });

  it("右侧短路不执行副作用", () => {
    const src = `function f(o) { var n = 0; var r = o?.x ?? (n++, 9); return [r, n]; }`;
    expect(runVM(src, "f", [{ x: 1 }])).toEqual([1, 0]);
    expect(runVM(src, "f", [null])).toEqual([9, 1]);
  });

  it("括号内的可选链调用保留 this", () => {
    const src = `function f(o) { return (o?.m)(2); }`;
    const obj = {
      v: 5,
      m(x: number) {
        return this.v + x;
      },
    };
    expect(runVM(src, "f", [obj])).toBe(7);
  });

  it("对象字面量方法 + 全部调用形态", () => {
    const src = [
      "function f() {",
      "  const a = { b() { return this._b; }, _b: { c: 42 } };",
      "  return [a?.b().c, (a?.b)().c, a.b?.().c, (a.b)?.().c, a?.b?.().c, (a?.b)?.().c];",
      "}",
    ].join("\n");
    expect(runVM(src, "f")).toEqual([42, 42, 42, 42, 42, 42]);
  });
});

describe("ES2020：空值合并 ??", () => {
  it("仅 null / undefined 走右侧", () => {
    const src = `function f(a, b) { return a ?? b; }`;
    compare(src, "f", [null, 1]);
    compare(src, "f", [undefined, 1]);
  });

  it("0 / '' / false 保留左值", () => {
    const src = `function f(a, b) { return a ?? b; }`;
    compare(src, "f", [0, 1]);
    compare(src, "f", ["", 1]);
    compare(src, "f", [false, 1]);
  });

  it("右侧惰性求值", () => {
    const src = `function f(a) { var n = 0; var r = a ?? (n++, 5); return [r, n]; }`;
    expect(runVM(src, "f", ["x"])).toEqual(["x", 0]);
    expect(runVM(src, "f", [null])).toEqual([5, 1]);
  });
});

describe("ES2016：幂运算 **", () => {
  it("基本运算", () => {
    compare(`function f(a, b) { return a ** b; }`, "f", [2, 10]);
  });

  it("右结合", () => {
    compare(`function f() { return 2 ** 3 ** 2; }`, "f");
  });

  it("与一元负号配合", () => {
    compare(`function f() { return (-2) ** 2; }`, "f");
  });

  it("小数与零次幂", () => {
    compare(`function f(a) { return a ** 0; }`, "f", [7]);
    compare(`function f(a) { return a ** 0.5; }`, "f", [9]);
  });
});
