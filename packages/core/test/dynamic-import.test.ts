import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
import { executeFunction, type ImportFn } from "@byteveil/core/advanced";

// 动态 import() 由宿主 importFn 实现（VM 不加载模块），返回模块命名空间的 Promise。
async function runModule(
  source: string,
  name: string,
  importFn?: ImportFn,
): Promise<unknown> {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "module",
  });
  return (await executeFunction(module, 0, { importFn })) as unknown;
}

describe("动态 import()（宿主提供）", () => {
  it("基本加载并读取命名空间", async () => {
    const src = `async function f() { const m = await import("./x.js"); return m.foo; }`;
    await expect(
      runModule(src, "f", () => Promise.resolve({ foo: 42 })),
    ).resolves.toBe(42);
  });

  it("动态 specifier（变量）", async () => {
    const src = `async function f() { var s = "./x.js"; const m = await import(s); return m.foo; }`;
    await expect(
      runModule(src, "f", () => Promise.resolve({ foo: 7 })),
    ).resolves.toBe(7);
  });

  it("命名空间对象多属性", async () => {
    const src = `async function f() { const m = await import("./x.js"); return [m.a, m.b]; }`;
    await expect(
      runModule(src, "f", () => Promise.resolve({ a: 1, b: 2 })),
    ).resolves.toEqual([1, 2]);
  });

  it("第二参数（import options）透传", async () => {
    const src = `async function f() { await import("./x.js", { with: { type: "json" } }); return 1; }`;
    let captured: unknown;
    await expect(
      runModule(src, "f", (_s, o) => {
        captured = o;
        return Promise.resolve({});
      }),
    ).resolves.toBe(1);
    expect(captured).toEqual({ with: { type: "json" } });
  });

  it("加载失败（reject）传播", async () => {
    const src = `async function f() { try { await import("./x.js"); return "no"; } catch (e) { return e.message; } }`;
    await expect(
      runModule(src, "f", () => Promise.reject(new Error("boom"))),
    ).resolves.toBe("boom");
  });

  it("未配置 importFn 时抛明确错误", async () => {
    const src = `async function f() { try { await import("./x.js"); return "no"; } catch (e) { return e.message; } }`;
    await expect(runModule(src, "f")).resolves.toBe(
      "Byteveil VM: dynamic import is not configured",
    );
  });
});
