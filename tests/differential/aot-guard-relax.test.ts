/**
 * 差分：放宽词法保护检查证明（try/catch/finally 与不访问受保护绑定的嵌套函数）。
 *
 * 验证编译期证明放宽后：
 * - 可证明的 try/catch/finally 仍与原生抛错 / 捕获 / finally 语义一致；
 * - 处理器访问未初始化词法绑定（TDZ）时仍保留保护标记并照常抛 ReferenceError；
 * - 嵌套函数只捕获参数 / var 时外层可省略保护标记，捕获受保护 let / const 时保留标记。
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

describe("差分：词法保护检查证明放宽", () => {
  it("可证明的 try/catch/finally 省略保护标记且语义与原生一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        "function f(n) { let s = 0; try { for (let i = 0; i < n; i++) s += i; } catch (e) { return -1; } return s; }",
        [5],
      ],
      [
        "function f(x) { let s = 1; try { if (x) throw new Error('x'); s = 2; } catch (e) { return s; } return s; }",
        [true],
      ],
      [
        "function f(x) { let s = 1; try { if (x) throw new Error('x'); s = 2; } catch (e) { return s; } return s; }",
        [false],
      ],
      [
        "function f(x) { let s = 0; try { s = 1; if (x) throw new Error('x'); } catch (e) { return s; } return s; }",
        [true],
      ],
      [
        "function f(n) { let s = 0; for (let i = 0; i < n; i++) { try { s += i; } finally { s += 0; } } return s; }",
        [5],
      ],
      [
        "function f(x) { let r = 0; try { if (x) throw new Error('x'); r = 1; } catch (e) { r = 2; } finally { r += 10; } return r; }",
        [true],
      ],
      [
        "function f(x) { let r = 0; try { if (x) throw new Error('x'); r = 1; } catch (e) { r = 2; } finally { r += 10; } return r; }",
        [false],
      ],
    ];
    for (const [src, args] of cases) {
      expectMatchesNative(src, "f", args);
      const { module } = compile(src, {
        functionName: "f",
        sourceType: "script",
      });
      expect(module.functions[0]!.flags & 768, src).toBe(768);
      const text = disassemble(module);
      expect(text, src).not.toContain("MARK_TEMPORAL_DEAD_ZONE");
      expect(text, src).not.toContain("MARK_CONSTANT_BINDING");
    }
  });

  it("异常处理器读取未初始化绑定时保留保护标记且仍抛 ReferenceError", () => {
    const cases: string[] = [
      "function f(x) { try { if (x) throw new Error('x'); } catch (e) { return y; } let y = 1; return y; }",
      "function f(x) { try { if (x) throw new Error('x'); } finally { if (x) return y; } let y = 1; return y; }",
      "function f(x) { try { if (x) throw new Error('x'); } catch (e) { y = 2; } let y; return y; }",
    ];
    for (const src of cases) {
      const { module } = compile(src, {
        functionName: "f",
        sourceType: "script",
      });
      expect(module.functions[0]!.flags & 768, src).not.toBe(768);
      const text = disassemble(module);
      expect(text, src).toMatch(
        /MARK_TEMPORAL_DEAD_ZONE|MARK_CONSTANT_BINDING/,
      );
      expect(expectMatchesNative(src, "f", [true]), src).toEqual({
        error: "ReferenceError",
      });
      expectMatchesNative(src, "f", [false]);
    }
  });

  it("嵌套函数只捕获非受保护绑定时省略保护标记且语义一致", () => {
    const src =
      "function f(n) { var total = 0; const g = () => total + n; let s = 0; for (let i = 0; i < n; i++) { s += g(); total++; } return s; }";
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions[0]!.flags & 768).toBe(768);
    // 仍有闭包捕获外层绑定，不能进入平坦帧。
    expect(module.functions[0]!.flags & 1024).toBe(0);
    const text = disassemble(module);
    expect(text).not.toContain("MARK_TEMPORAL_DEAD_ZONE");
    expect(text).not.toContain("MARK_CONSTANT_BINDING");
    expect(expectMatchesNative(src, "f", [4])).toEqual({ value: 22 });
  });

  it("嵌套函数（含多级）捕获受保护绑定时保留保护标记", () => {
    const cases: string[] = [
      "function f(n) { let total = 0; const g = () => total + 1; for (let i = 0; i < n; i++) total = g(); return total; }",
      "function f(n) { let s = 1; function g() { return function () { return s; }; } return g()() + n; }",
      "function f(n) { var total = 0; const g = () => { total += inc; }; try { g(); } catch (e) { return e.constructor.name; } let inc = n; g(); return total; }",
    ];
    for (const src of cases) {
      const { module } = compile(src, {
        functionName: "f",
        sourceType: "script",
      });
      expect(module.functions[0]!.flags & 768, src).not.toBe(768);
      const text = disassemble(module);
      expect(text, src).toMatch(
        /MARK_TEMPORAL_DEAD_ZONE|MARK_CONSTANT_BINDING/,
      );
      if (src.includes("total += inc")) {
        // 确认走了融合后的双上值形态，而不是能直接看到 load-up 的未融合形态。
        expect(text).toContain("ADD_ACCUMULATE_UPVALUE_UPVALUE");
      }
      expectMatchesNative(src, "f", [4]);
    }
  });
});
