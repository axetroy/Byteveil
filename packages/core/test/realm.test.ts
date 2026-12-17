import { describe, expect, it } from "vitest";

import { ensureResourceManagementGlobals } from "../src/runtime/vm/realm.js";

// realm 内建补齐是纯逻辑，可直接单测，无需依赖 using 语法在宿主引擎上的支持。
describe("ensureResourceManagementGlobals", () => {
  it("补齐 Symbol.dispose / asyncDispose / SuppressedError", () => {
    // 模拟一个 realm 的 Symbol 构造器：function 且带 for 方法，
    // 避免污染宿主真实的全局 Symbol。
    const registry = new Map<string, symbol>();
    const FakeSymbol = function () {
      return undefined;
    } as unknown as { for: (k: string) => symbol };
    FakeSymbol.for = (k: string) => {
      if (!registry.has(k)) registry.set(k, Symbol(k));
      return registry.get(k)!;
    };

    const globals: Record<string, unknown> = { Symbol: FakeSymbol, Error };
    ensureResourceManagementGlobals(globals);

    const SymbolCtor = globals.Symbol as unknown as {
      dispose?: symbol;
      asyncDispose?: symbol;
    };
    // 用 Symbol.for 注册，跨 realm 同一身份。
    expect(SymbolCtor.dispose).toBe(registry.get("nodejs.dispose"));
    expect(SymbolCtor.asyncDispose).toBe(registry.get("nodejs.asyncDispose"));

    const SuppressedError = globals.SuppressedError as {
      new (
        error?: unknown,
        suppressed?: unknown,
        message?: unknown,
      ): {
        error: unknown;
        suppressed: unknown;
        message: string;
      };
      prototype: object;
      name: string;
    };
    expect(typeof SuppressedError).toBe("function");
    expect(SuppressedError.name).toBe("SuppressedError");
  });

  it("已存在的内建保持不变（幂等）", () => {
    const existing = Symbol("custom");
    const ExistingSuppressed = class extends Error {};
    const globals: Record<string, unknown> = {
      Symbol: {
        for: (_k: string) => existing,
        dispose: existing,
        asyncDispose: existing,
      },
      SuppressedError: ExistingSuppressed,
    };
    ensureResourceManagementGlobals(globals);
    expect((globals.Symbol as { dispose?: symbol }).dispose).toBe(existing);
    expect(globals.SuppressedError).toBe(ExistingSuppressed);
  });

  it("SuppressedError 实例携带 error / suppressed / message", () => {
    const globals: Record<string, unknown> = { Error };
    ensureResourceManagementGlobals(globals);
    const SuppressedError = globals.SuppressedError as {
      new (
        error: unknown,
        suppressed: unknown,
        message?: unknown,
      ): {
        error: unknown;
        suppressed: unknown;
        message: string;
      };
    };
    const inner = new Error("inner");
    const outer = new SuppressedError(inner, "suppressed", "boom");
    expect(outer.error).toBe(inner);
    expect(outer.suppressed).toBe("suppressed");
    expect(outer.message).toBe("boom");

    // 不带 new 调用同样构造对象（规范允许）。
    const fn = SuppressedError as unknown as (
      error?: unknown,
      suppressed?: unknown,
      message?: unknown,
    ) => object;
    const bare = fn(inner, undefined);
    expect(bare).toHaveProperty("error", inner);
  });

  it("SuppressedError 继承自 Error，且 message 默认空串", () => {
    const globals: Record<string, unknown> = { Error };
    ensureResourceManagementGlobals(globals);
    const SuppressedError = globals.SuppressedError as {
      new (
        error?: unknown,
        suppressed?: unknown,
      ): {
        message: string;
      };
      prototype: object;
    };
    const e = new SuppressedError(new Error("x"), undefined);
    expect(e).toBeInstanceOf(Error);
    expect(e.message).toBe("");
    // 原型链指向 Error.prototype。
    expect(Object.getPrototypeOf(SuppressedError.prototype)).toBe(
      Error.prototype,
    );
  });

  it("缺少 Symbol 或 Error 时安全跳过", () => {
    // 无 Symbol：installDisposeSymbols 直接返回。
    expect(() => ensureResourceManagementGlobals({})).not.toThrow();
    // 无 Error：installSuppressedError 直接返回（用内建 Error 兜底）。
    expect(() =>
      ensureResourceManagementGlobals({ Symbol: { for: () => Symbol("x") } }),
    ).not.toThrow();
  });
});
