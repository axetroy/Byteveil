/**
 * 差分：局部槽写保护掩码（constant / fnNameBinding / tdz）分类前移后的语义一致性。
 *
 * 预解码推导的掩码只在「确定无保护标志」的槽位上跳过三项 Cell 字段检查；
 * 这里逐类对比原生 JS 与 VM 的返回值、异常类型与求值顺序副作用。
 */
import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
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

function nativeOutcome(
  source: string,
  name: string,
  args: unknown[] = [],
): Outcome {
  const fn = new Function(`${source}\nreturn ${name};`)() as (
    ...a: unknown[]
  ) => unknown;
  return outcome(() => fn(...args));
}

function vmOutcome(
  source: string,
  name: string,
  args: unknown[] = [],
  globalObject?: object,
): Outcome {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  return outcome(() => executeFunction(module, 0, { args, globalObject }));
}

function expectMatchesNative(
  source: string,
  name = "f",
  args: unknown[] = [],
  globalObject?: object,
): Outcome {
  const native = nativeOutcome(source, name, args);
  const vm = vmOutcome(source, name, args, globalObject);
  expect(vm).toEqual(native);
  return vm;
}

describe("差分：局部槽写保护分类前移", () => {
  it("const 重新赋值在所有写回形态下都抛 TypeError", () => {
    const cases: Array<[string, unknown[]]> = [
      [`function f() { const c = 1; c = 2; return c; }`, []],
      [`function f() { const c = 1; c += 2; return c; }`, []],
      [`function f() { const c = 1; c += 1; return c; }`, []],
      [`function f() { const c = 1; c++; return c; }`, []],
      [`function f() { const c = 1; --c; return c; }`, []],
      [`function f() { const c = 1; c |= 2; return c; }`, []],
      [`function f() { const c = 1; c &= 3; return c; }`, []],
      [`function f() { const c = 1; c <<= 1; return c; }`, []],
      [`function f() { const c = 1; const k = 3; c = k; return c; }`, []],
      [`function f(o) { const c = 1; c = o.k; return c; }`, [{ k: 5 }]],
      [`function f(o) { const c = 1; c += o.k; return c; }`, [{ k: 5 }]],
      [`function f(o) { const c = 1; c = o["k"]; return c; }`, [{ k: 5 }]],
      [`function f(o) { const c = 1; c += o["k"]; return c; }`, [{ k: 5 }]],
      [`function f(a) { const c = 1; c += a[0]; return c; }`, [[7]]],
      [`function f(a) { const c = 1; c += a[0] * 2; return c; }`, [[7]]],
      [
        `function f(a) { const c = 1; let i = 0; c += a[i++]; return c; }`,
        [[7]],
      ],
    ];
    for (const [src, args] of cases) {
      expect(expectMatchesNative(src, "f", args)).toEqual({
        error: "TypeError",
      });
    }
  });

  it("写保护检查前仍完整求值右侧副作用", () => {
    const src = [
      "function f(log) {",
      "  const c = 1;",
      "  const obj = { valueOf() { log.push('valueOf'); return 2; } };",
      "  c += obj;",
      "  return c;",
      "}",
    ].join("\n");
    const vmLog: string[] = [];
    const nativeLog: string[] = [];
    expect(vmOutcome(src, "f", [vmLog])).toEqual(
      outcome(() => {
        const fn = new Function(`${src}\nreturn f;`)();
        return fn(nativeLog);
      }),
    );
    expect(vmLog).toEqual(nativeLog);
    expect(vmLog).toEqual(["valueOf"]);
  });

  it("命名函数表达式名称绑定在严格 / 非严格模式下的行为一致", () => {
    const nonStrict = [
      "function f() {",
      "  var g = function foo() {",
      "    foo = 1;",
      "    return typeof foo;",
      "  };",
      "  return [g(), g === g, g.name].join(',');",
      "}",
    ].join("\n");
    expect(expectMatchesNative(nonStrict)).toEqual({
      value: "function,true,foo",
    });

    const nonStrictAcc = [
      "function f() {",
      "  var g = function foo() {",
      "    var before = typeof foo;",
      "    foo += 1;",
      "    return before + ':' + typeof foo;",
      "  };",
      "  return g();",
      "}",
    ].join("\n");
    expect(expectMatchesNative(nonStrictAcc)).toEqual({
      value: "function:function",
    });

    const strict = [
      "function f() {",
      "  var g = function foo() {",
      "    'use strict';",
      "    foo = 1;",
      "    return typeof foo;",
      "  };",
      "  return g();",
      "}",
    ].join("\n");
    expect(expectMatchesNative(strict)).toEqual({ error: "TypeError" });

    const strictAcc = [
      "function f() {",
      "  var g = function foo() {",
      "    'use strict';",
      "    foo += 1;",
      "    return typeof foo;",
      "  };",
      "  return g();",
      "}",
    ].join("\n");
    expect(expectMatchesNative(strictAcc)).toEqual({ error: "TypeError" });
  });

  it("TDZ 读写与初始化顺序一致", () => {
    expect(
      expectMatchesNative(`function f() { return x; let x = 1; }`),
    ).toEqual({ error: "ReferenceError" });
    expect(
      expectMatchesNative(
        `function f() { let x = 1; return x + y; let y = 2; }`,
      ),
    ).toEqual({ error: "ReferenceError" });
    expect(
      expectMatchesNative(
        `function f() { let x = 1; try { x += y; } catch (e) { return x; } let y = 2; }`,
      ),
    ).toEqual({ value: 1 });
    expect(
      expectMatchesNative(
        `function f() { 'use strict'; try { x = 3; } catch (e) { return e instanceof ReferenceError; } let x = 2; }`,
      ),
    ).toEqual({ value: true });
    expect(
      expectMatchesNative(
        `function f() { try { x++; } catch (e) { return e instanceof ReferenceError; } let x = 2; }`,
      ),
    ).toEqual({ value: true });
    expect(
      expectMatchesNative(
        `function f() { let a; a += 1; let b = a + 2; return b; }`,
      ),
    ).toEqual({ value: Number.NaN });
  });

  it("for (let i ...) 的 REFRESH_BINDING 保持每次迭代独立绑定", () => {
    const src = [
      "function f() {",
      "  var fs = [];",
      "  for (let i = 0; i < 3; i++) {",
      "    let v = i * 2;",
      "    fs.push(function() { v += 1; return v + i; });",
      "  }",
      "  return fs.map(function(g) { return g(); }).join(',');",
      "}",
    ].join("\n");
    expect(expectMatchesNative(src)).toEqual({ value: "1,4,7" });
  });

  it("槽位复用后保护标志不串位", () => {
    const src = [
      "function f(flag) {",
      "  if (flag) {",
      "    const c = 10;",
      "    try { c += 1; } catch (e) { return e instanceof TypeError; }",
      "    return c;",
      "  }",
      "  let x = 5;",
      "  x += 2;",
      "  return x;",
      "}",
    ].join("\n");
    expect(expectMatchesNative(src, "f", [true])).toEqual({ value: true });
    expect(expectMatchesNative(src, "f", [false])).toEqual({ value: 7 });
  });
});
