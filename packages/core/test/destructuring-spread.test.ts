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

describe("A 类：解构声明 / spread", () => {
  it("数组解构声明", () => {
    const src = `function f(a) { var [x, y] = a; return x + y; }`;
    expect(runVM(src, "f", [[1, 2]])).toBe(native(src, "f")([1, 2]));
  });

  it("对象解构声明", () => {
    const src = `function f(o) { var { x, y } = o; return x * y; }`;
    expect(runVM(src, "f", [{ x: 2, y: 3 }])).toBe(
      native(src, "f")({ x: 2, y: 3 }),
    );
  });

  it("嵌套解构 + 默认值", () => {
    const src = `function f(o) { var { a: [x, y = 5] } = o; return x + y; }`;
    expect(runVM(src, "f", [{ a: [1] }])).toBe(native(src, "f")({ a: [1] }));
  });

  it("数组解构 rest", () => {
    const src = `function f(a) { var [x, ...rest] = a; return rest.join(","); }`;
    expect(runVM(src, "f", [[1, 2, 3]])).toBe(native(src, "f")([1, 2, 3]));
  });

  it("数组字面量 spread", () => {
    const src = `function f(a, b) { return [0, ...a, 9].concat(b).join(","); }`;
    expect(runVM(src, "f", [[1, 2], [3]])).toBe(native(src, "f")([1, 2], [3]));
  });

  it("对象字面量 spread", () => {
    const src = `function f(a) { var o = { x: 1, ...a, z: 3 }; return o.x + o.y + o.z; }`;
    expect(runVM(src, "f", [{ y: 2 }])).toBe(native(src, "f")({ y: 2 }));
  });

  it("调用参数 spread", () => {
    const src = `function f(a) { return Math.max(...a); }`;
    expect(runVM(src, "f", [[3, 1, 4]])).toBe(native(src, "f")([3, 1, 4]));
  });

  it("成员调用 spread 保留 this", () => {
    const src = `function f(o, a) { return o.m(...a); }`;
    const obj = {
      v: 10,
      m(this: { v: number }, x: number, y: number) {
        return this.v + x + y;
      },
    };
    expect(runVM(src, "f", [obj, [1, 2]])).toBe(native(src, "f")(obj, [1, 2]));
  });

  it("for-of 数组解构循环变量", () => {
    const src = `function f(xs) { var s = 0; for (const [a, b] of xs) { s += a + b; } return s; }`;
    expect(
      runVM(src, "f", [
        [
          [1, 2],
          [3, 4],
        ],
      ]),
    ).toBe(
      native(
        src,
        "f",
      )([
        [1, 2],
        [3, 4],
      ]),
    );
  });

  it("for-of 对象解构循环变量", () => {
    const src = `function f(xs) { var s = ""; for (const { x } of xs) { s += x; } return s; }`;
    expect(runVM(src, "f", [[{ x: "a" }, { x: "b" }]])).toBe(
      native(src, "f")([{ x: "a" }, { x: "b" }]),
    );
  });

  it("for-of 解构默认值", () => {
    const src = `function f(xs) { var s = 0; for (const [a = 1] of xs) { s += a; } return s; }`;
    expect(runVM(src, "f", [[[], [5]]])).toBe(native(src, "f")([[], [5]]));
  });
});
