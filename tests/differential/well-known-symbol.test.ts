/**
 * 差分：内建 `Symbol` well-known 符号读取专化为 LOAD_WELL_KNOWN_SYMBOL。
 *
 * 全局 `Symbol` 未被遮蔽 / 改写时直接压入内建 well-known 符号；否则按
 * `LOAD_GLOBAL + 属性读取` 的完整语义回退，确保改写、自定义全局对象与
 * 词法遮蔽下结果与原生一致。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";
import { createExecutor, executeFunction } from "@byteveil/core/advanced";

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

function compileFunction(source: string, name = "f") {
  return compile(source, { functionName: name, sourceType: "script" }).module;
}

describe("差分：内建 Symbol well-known 符号专化", () => {
  it("读取 well-known 符号编译为 LOAD_WELL_KNOWN_SYMBOL", () => {
    const iterator = compileFunction(
      "function f() { return Symbol.iterator; }",
    );
    const asm = disassemble(iterator);
    expect(asm).toContain("LOAD_WELL_KNOWN_SYMBOL");
    expect(asm).not.toContain("LOAD_GLOBAL");

    const usingSrc =
      "function f() { let d = 0; { using r = { [Symbol.dispose]() { d = 1; } }; } return d; }";
    const resource = compileFunction(usingSrc);
    expect(disassemble(resource)).toContain("LOAD_WELL_KNOWN_SYMBOL");
    expect(disassemble(resource)).toContain('"dispose"');
    expect(executeFunction(resource, 0, { args: [] })).toBe(1);
  });

  it("常见 well-known 符号读取与原生一致", () => {
    const source = `function f() {
      return [
        Symbol.iterator === Symbol.iterator,
        Symbol.asyncIterator === Symbol.asyncIterator,
        Symbol.hasInstance === Symbol.hasInstance,
        Symbol.toStringTag === Symbol.toStringTag,
        typeof Symbol.dispose,
        typeof Symbol.asyncDispose,
      ];
    }`;
    const nativeFn = new Function(`${source}\nreturn f;`)() as () => unknown;
    const module = compileFunction(source);
    expect(executeFunction(module, 0, { args: [] })).toEqual(nativeFn());
  });

  it("全局 Symbol 被改写时按属性读取语义回退", () => {
    const source = "function f() { return Symbol.iterator; }";
    const module = compileFunction(source);
    // 执行器创建本身依赖全局 Symbol，必须在改写之前建好。
    const executor = createExecutor(module);
    const nativeFn = new Function(`${source}\nreturn f;`)() as () => unknown;
    const original = globalThis.Symbol;
    let reads = 0;
    const fake = {
      get iterator() {
        reads++;
        return 42;
      },
      toStringTag: 7,
    };
    try {
      (globalThis as { Symbol: unknown }).Symbol = fake;
      const native = outcome(() => nativeFn());
      const nativeReads = reads;
      reads = 0;
      const vm = outcome(() => executor.call(0, []));
      expect(vm).toEqual(native);
      expect(reads).toBe(nativeReads);
      expect(reads).toBe(1);
    } finally {
      (globalThis as { Symbol: unknown }).Symbol = original;
    }
  });

  it("自定义全局对象时按其 Symbol 属性读取", () => {
    const module = compileFunction("function f() { return Symbol.iterator; }");
    expect(
      executeFunction(module, 0, {
        args: [],
        globalObject: { Symbol: { iterator: 7 } },
      }),
    ).toBe(7);
  });

  it("词法遮蔽 Symbol 时仍读取局部绑定", () => {
    const source = `function f() {
      const Symbol = { iterator: 42 };
      return Symbol.iterator;
    }`;
    const nativeFn = new Function(`${source}\nreturn f;`)() as () => unknown;
    const module = compileFunction(source);
    expect(executeFunction(module, 0, { args: [] })).toBe(nativeFn());
  });
});
