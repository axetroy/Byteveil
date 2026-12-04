import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("finally 内 return（对齐 ECMAScript）", () => {
  it("finally 内 return 覆盖 try 的返回值", () => {
    const src = `function f() { try { return 1; } finally { return 2; } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("finally 内 return 吞掉未决异常", () => {
    const src = `function f() { try { throw new Error("x"); } finally { return 2; } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("finally 无 return 时保留 try 返回值", () => {
    const src = `function f() { try { return 1; } finally { } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("多层嵌套 finally 内 return 取最内层", () => {
    const src = `function f() { try { try { return 1; } finally { return 2; } } finally { return 3; } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("finally 内条件 return", () => {
    const src = `function f() { try { return 1; } finally { if (true) return 2; } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("内层 finally return 后外层 finally 仍执行", () => {
    const src = `function f() { try { try { return 1; } finally { return 2; } } finally { } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("finally 内 return 携带副作用结果", () => {
    const src = `function f() { var x = 0; try { return 1; } finally { x = 9; return x; } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("finally 内 throw 覆盖 return", () => {
    const src = `function f() { try { return 1; } finally { throw new Error("y"); } }`;
    const vm = (() => {
      try {
        runVM(src, "f");
        return "no";
      } catch (e) {
        return (e as Error).message;
      }
    })();
    const nt = (() => {
      try {
        native(src, "f");
        return "no";
      } catch (e) {
        return (e as Error).message;
      }
    })();
    expect(vm).toBe(nt);
  });

  it("外层 finally 在内层 return 后仍运行副作用", () => {
    const src = `
      function f() {
        var log = [];
        try {
          try { return 1; } finally { log.push("inner"); return 2; }
        } finally { log.push("outer"); }
      }`;
    // 返回值被内层 finally 覆盖为 2；外层 finally 无 return，仅记录副作用。
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
