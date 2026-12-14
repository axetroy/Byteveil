import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
import { executeFunction } from "@byteveil/core/advanced";

// import.meta 由宿主提供（VM 单函数模块 → 一份对象），这里验证透传语义。
// 注意：import.meta 仅在模块（sourceType: module）中合法。
function runModule(source: string, name: string, importMeta?: object): unknown {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "module",
  });
  return executeFunction(module, 0, { importMeta });
}

describe("import.meta（宿主提供）", () => {
  it("默认空对象", () => {
    const src = `function f() { return typeof import.meta; }`;
    expect(runModule(src, "f")).toBe("object");
  });

  it("url 透传", () => {
    const src = `function f() { return import.meta.url; }`;
    expect(runModule(src, "f", { url: "file:///x.js" })).toBe("file:///x.js");
  });

  it("自定义属性", () => {
    const src = `function f() { return import.meta.foo; }`;
    expect(runModule(src, "f", { foo: 42 })).toBe(42);
  });

  it("宿主函数 resolve", () => {
    const src = `function f() { return import.meta.resolve("a"); }`;
    expect(runModule(src, "f", { resolve: (s: string) => s + "!" })).toBe("a!");
  });

  it("解构", () => {
    const src = `function f() { var { url } = import.meta; return url; }`;
    expect(runModule(src, "f", { url: "u" })).toBe("u");
  });

  it("同一对象引用", () => {
    const src = `function f() { return import.meta === import.meta; }`;
    expect(runModule(src, "f")).toBe(true);
  });

  it("方法调用 this 绑定", () => {
    const src = `function f() { return import.meta.get(); }`;
    expect(
      runModule(src, "f", {
        name: "n",
        get(this: { name: string }) {
          return this.name;
        },
      }),
    ).toBe("n");
  });
});
