/**
 * 差分：绑定保护检查静态化（P0 阶段 A）。
 *
 * 编译期给函数打上 constFree / tdzFree 标志后，热路径会跳过对应 Cell 检查。
 * 这里锁定：
 * - 无 let/const 的函数与可证明无保护的 let/const 函数（tdzFree）执行结果与原生一致；
 * - 仍有 TDZ 读取 / const 写入风险的形态照常抛错，不被静态化绕过；
 * - 闭包 / 上值 / 全局词法绑定不因调用帧的 tdzFree 而误跳过检查；
 * - 函数标志位只对静态可证明的函数置位。
 */
import { describe, expect, it } from "vitest";

import { compile, decode, serialize } from "@byteveil/core";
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
): Outcome {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  return outcome(() => executeFunction(module, 0, { args }));
}

function expectMatchesNative(
  source: string,
  name = "f",
  args: unknown[] = [],
): Outcome {
  const native = nativeOutcome(source, name, args);
  const vm = vmOutcome(source, name, args);
  expect(vm).toEqual(native);
  return vm;
}

describe("差分：绑定保护检查静态化", () => {
  it("无词法绑定的函数（tdzFree）结果与原生一致", () => {
    expectMatchesNative(
      "function f(n) { if (n <= 0) return 0; return n + f(n - 1); }",
      "f",
      [6],
    );
    expectMatchesNative(
      "function f(n) { var s = 0; for (var i = 0; i < n; i++) s += i; return s; }",
      "f",
      [10],
    );
    expectMatchesNative(
      "function f(a, b) { return a * 3 + b * 2; }",
      "f",
      [4, 5],
    );
  });

  it("带 let 的函数（可证明时）循环与读写结果一致", () => {
    expectMatchesNative(
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }",
      "f",
      [10],
    );
    expectMatchesNative(
      "function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i]; return s; }",
      "f",
      [[1, 2, 3, 4]],
    );
    expectMatchesNative(
      "function f(n) { let x = 1; for (let i = 0; i < n; i++) x = (x ^ i) & 255 | 7; return x; }",
      "f",
      [9],
    );
  });

  it("仍有 let 时 TDZ 读取照常抛 ReferenceError", () => {
    const cases: string[] = [
      "function f() { return x; let x = 1; }",
      "function f() { let x = x; return x; }",
      "function f() { { return x; let x = 1; } }",
      "function f() { let x = 1; { let y = x + z; let z = 2; return y; } }",
    ];
    for (const src of cases) {
      expect(expectMatchesNative(src)).toEqual({ error: "ReferenceError" });
    }
  });

  it("const / 命名函数表达式绑定仍保留写保护", () => {
    expect(
      expectMatchesNative("function f() { const c = 1; c = 2; return c; }"),
    ).toEqual({ error: "TypeError" });
    expect(
      expectMatchesNative("function f() { const c = 1; c += 2; return c; }"),
    ).toEqual({ error: "TypeError" });
    expect(
      expectMatchesNative(
        "function f() { var g = function foo() { 'use strict'; foo = 1; return typeof foo; }; return g(); }",
      ),
    ).toEqual({ error: "TypeError" });
    expect(
      expectMatchesNative(
        "function f() { var g = function foo() { foo = 1; return typeof foo; }; return g(); }",
      ),
    ).toEqual({ value: "function" });
  });

  it("箭头函数读取外层 TDZ / const 时仍检查外层 Cell", () => {
    const tdzRead = [
      "function f() {",
      "  const get = () => x;",
      "  try { return get(); } catch (e) { return e.name; }",
      "  let x = 1;",
      "}",
    ].join("\n");
    expect(expectMatchesNative(tdzRead)).toEqual({ value: "ReferenceError" });

    const constWrite = [
      "function f() {",
      "  const x = 1;",
      "  const g = () => { x = 2; return x; };",
      "  try { return g(); } catch (e) { return e.name; }",
      "}",
    ].join("\n");
    expect(expectMatchesNative(constWrite)).toEqual({ value: "TypeError" });
  });

  it("try / catch / finally 与无词法绑定函数语义一致", () => {
    const src = [
      "function f(n) {",
      "  var s = 0;",
      "  try { if (n % 2 === 0) throw new Error('x'); s = 2; }",
      "  catch (e) { s = 3; }",
      "  finally { s += 1; }",
      "  return s;",
      "}",
    ].join("\n");
    expectMatchesNative(src, "f", [2]);
    expectMatchesNative(src, "f", [3]);
  });

  it("编译期只对可证明的函数置位 constFree / tdzFree", () => {
    const flagsOf = (src: string): number =>
      compile(src).module.functions[0]!.flags;
    const hasConstFree = (flags: number): boolean => (flags & 256) !== 0;
    const hasTdzFree = (flags: number): boolean => (flags & 512) !== 0;

    expect(hasConstFree(flagsOf("function f(n) { return n + 1; }"))).toBe(true);
    expect(hasTdzFree(flagsOf("function f(n) { return n + 1; }"))).toBe(true);

    const sum = flagsOf(
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }",
    );
    expect(hasConstFree(sum)).toBe(true);
    // must-initialized 分析能证明 let 循环里的读写都在初始化之后。
    expect(hasTdzFree(sum)).toBe(true);

    const withConst = flagsOf("function f() { const x = 1; return x; }");
    expect(hasConstFree(withConst)).toBe(true);
    expect(hasTdzFree(withConst)).toBe(true);

    // 真正存在 TDZ 读取 / 非法写入风险的形态不得置位。
    const tdzRead = flagsOf("function f() { return x; let x = 1; }");
    expect(hasTdzFree(tdzRead)).toBe(false);
    const constWrite = flagsOf(
      "function f() { const c = 1; c = 2; return c; }",
    );
    expect(hasConstFree(constWrite)).toBe(false);
    expect(hasTdzFree(constWrite)).toBe(false);

    const generator = flagsOf("function* f() { var x = 1; yield x; }");
    expect(hasTdzFree(generator)).toBe(false);
  });

  it("平坦帧只用于无嵌套函数且不含槽位敏感指令的叶子函数", () => {
    const FLAT = 1024;
    const flagsOf = (src: string): number =>
      compile(src).module.functions[0]!.flags;
    const isFlat = (flags: number): boolean => (flags & FLAT) !== 0;

    expect(
      isFlat(flagsOf("function f(n){ if(n<=1) return n; return f(n-1)+1; }")),
    ).toBe(true);
    expect(isFlat(flagsOf("function f(x){ return x > 0 ? x : -x; }"))).toBe(
      true,
    );

    const withClosure = compile(
      "function f(){ var x = 1; return function(){ return x; }; }",
    ).module;
    expect(withClosure.functions.some((fn) => isFlat(fn.flags))).toBe(false);

    expect(isFlat(flagsOf("function f(){ return arguments.length; }"))).toBe(
      false,
    );
    expect(isFlat(flagsOf("function f(){ var x=1; return ()=>x; }"))).toBe(
      false,
    );
    expect(isFlat(flagsOf("function* f(){ var x=1; yield x; }"))).toBe(false);
  });

  it("平坦帧标志经序列化往返保留，执行结果与原生一致", () => {
    const src = "function f(n){ if(n<=1) return n; return f(n-1)+1; }";
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    expect((module.functions[0]!.flags & 1024) !== 0).toBe(true);
    const decoded = decode(serialize(module));
    expect(decoded.functions[0]!.flags).toBe(module.functions[0]!.flags);
    expectMatchesNative(src, "f", [18]);
  });
});
