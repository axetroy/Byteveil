/**
 * 差分：局部字面量聚合标量替换。
 *
 * 非逃逸的局部对象 / 数组字面量，在全部使用都是静态属性 / 下标读取时，
 * 去掉聚合分配与属性读取，直接落到临时槽。任何逃逸、写入、闭包捕获、
 * 动态键或非静态读取都必须保守回退，保持与原生 JS 一致。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";
import { executeFunction } from "@byteveil/core/advanced";

type Outcome = { value?: unknown; error?: string };

function outcome(run: () => unknown): Outcome {
  try {
    return { value: run() };
  } catch (error) {
    return {
      error: (error as { constructor?: { name?: string } })?.constructor?.name,
    };
  }
}

function expectMatchesNative(
  source: string,
  name = "f",
  args: unknown[] = [],
): Outcome {
  const nativeFn = new Function(`${source}\nreturn ${name};`)() as (
    ...a: unknown[]
  ) => unknown;
  const native = outcome(() => nativeFn(...args));
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  const vm = outcome(() => executeFunction(module, 0, { args }));
  expect(vm).toEqual(native);
  return vm;
}

describe("差分：局部字面量聚合标量替换", () => {
  it("对象与数组字面量去掉分配和属性读取，数组展开仍保留守卫", () => {
    const objSrc = `function f(n) { let s = 0; for (let i = 0; i < n; i++) { const obj = { ...{ a: i, b: i + 1 } }; s += obj.a + obj.b; } return s; }`;
    const objAsm = disassemble(compile(objSrc, { functionName: "f" }).module);
    expect(objAsm).not.toContain("MAKE_OBJECT");
    expect(objAsm).not.toContain("GET_PROPERTY");
    expectMatchesNative(objSrc, "f", [10]);

    const arrSrc = `function f(n) { let s = 0; for (let i = 0; i < n; i++) { const arr = [i, i + 1, i + 2]; s += arr[0] + arr[1] + arr[2]; } return s; }`;
    const arrAsm = disassemble(compile(arrSrc, { functionName: "f" }).module);
    expect(arrAsm).not.toContain("MAKE_ARRAY");
    expect(arrAsm).not.toContain("GET_PROPERTY");
    expectMatchesNative(arrSrc, "f", [10]);
  });

  it("重复键 / 嵌套字面量 / 字符串数字键 / 求值顺序与原生一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        "function f() { const o = { a: 1, b: 2, a: 3 }; return o.a + o.b; }",
        [],
      ],
      [
        "function f() { const o = { a: { b: 1 }, c: 2 }; return o.a.b + o.c; }",
        [],
      ],
      [
        "function f() { const a = [1, 2, 3]; return a['1'] + a[0] + a['2']; }",
        [],
      ],
      ["function f() { const o = { a: 1 }; return o['a'] + o[`a`]; }", []],
      [
        `function f() { const log = []; const o = { a: (log.push('a'), 1), b: (log.push('b'), 2) }; return [o.a, o.b, log.join('')]; }`,
        [],
      ],
      [
        "function f(n) { let s = 0; for (let i = 0; i < n; i++) { const a = [i, i * 2]; s += a[0] + a[1]; } return s; }",
        [10],
      ],
    ];
    for (const [src, args] of cases) expectMatchesNative(src, "f", args);
  });

  it("稠密数组字面量的 .length 折叠为常量，下标与长度读取混合仍正确", () => {
    const src =
      "function f() { const a = [1, 2, 3]; return a.length + a[0] + a[2] * a.length; }";
    const asm = disassemble(compile(src, { functionName: "f" }).module);
    expect(asm).not.toContain("MAKE_ARRAY");
    expect(asm).not.toContain("GET_PROPERTY");
    expectMatchesNative(src, "f", []);

    const loopSrc =
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) { const a = [i, i + 1]; s += a.length + a[0] + a[1]; } return s; }";
    const loopAsm = disassemble(compile(loopSrc, { functionName: "f" }).module);
    expect(loopAsm).not.toContain("MAKE_ARRAY");
    expect(loopAsm).not.toContain("GET_PROPERTY");
    expectMatchesNative(loopSrc, "f", [5]);

    const onlyLengthSrc =
      "function f() { const a = [1, 2, 3]; return a.length; }";
    const onlyLengthAsm = disassemble(
      compile(onlyLengthSrc, { functionName: "f" }).module,
    );
    expect(onlyLengthAsm).not.toContain("MAKE_ARRAY");
    expect(onlyLengthAsm).not.toContain("GET_PROPERTY");
    expect(expectMatchesNative(onlyLengthSrc, "f", [])).toEqual({ value: 3 });

    const orderSrc =
      "function f() { const log = []; const a = [log.push('a'), log.push('b')]; return a.length + ':' + log.join(''); }";
    expect(expectMatchesNative(orderSrc, "f", [])).toEqual({ value: "2:ab" });
  });

  it("逃逸 / 写入 / 动态键 / 闭包捕获 / 非静态读取均正确回退", () => {
    const cases: Array<[string, unknown[]]> = [
      ["function f() { const o = { a: 1 }; return o; }", []],
      ["function f() { const a = [1, 2]; return a; }", []],
      ["function f() { const o = { a: 1 }; o.a = 5; return o.a; }", []],
      ["function f() { const o = { a: 1 }; const k = 'a'; return o[k]; }", []],
      ["function f() { const o = { a: 1 }; return (() => o.a)(); }", []],
      [
        "function f() { const a = [1, 2, 3]; let s = 0; for (const x of a) s += x; return s; }",
        [],
      ],
      ["function f() { const a = [1, , 3]; return a[0] + a[2]; }", []],
      ["function f() { const a = [1, , 3]; return a.length; }", []],
      ["function f() { const a = [...[1, 2, 3]]; return a.length; }", []],
      ["function f() { const a = [1, 2, 3]; return [a.length]; }", []],
      ["function f(x) { const o = { a: x }; return String(o); }", [7]],
      [
        "function f() { const o = { a: 1 }; const p = { ...o, b: 2 }; return p.a + p.b; }",
        [],
      ],
      ["function f() { const a = [1, 2]; return [...a]; }", []],
      ["function f() { const a = [1, 2]; return a[5]; }", []],
      ["function f() { const o = { a: 1 }; return typeof o; }", []],
      [
        "function f() { const o = { a: 1 }; if (true) return o.a; return 0; }",
        [],
      ],
    ];
    for (const [src, args] of cases) expectMatchesNative(src, "f", args);
  });
});
