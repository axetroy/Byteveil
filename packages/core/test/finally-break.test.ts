import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("try/finally 内 break/continue", () => {
  it("try 内 break 触发 finally", () => {
    const src = `
      function f() {
        var log = [];
        for (var i = 0; i < 3; i++) { try { break; } finally { log.push(i); } }
        return log;
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("try 内 continue 触发 finally", () => {
    const src = `
      function f() {
        var log = [];
        for (var i = 0; i < 3; i++) { try { continue; } finally { log.push(i); } }
        return log;
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("try/catch/finally 内 break 触发 finally", () => {
    const src = `
      function f() {
        var log = [];
        for (var i = 0; i < 3; i++) {
          try { break; } catch (e) { log.push("c"); } finally { log.push("f" + i); }
        }
        return log;
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("嵌套 try/finally 内 break 依次触发", () => {
    const src = `
      function f() {
        var log = [];
        for (var i = 0; i < 2; i++) {
          try {
            try { break; } finally { log.push("inner"); }
          } finally { log.push("outer"); }
        }
        return log;
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("带标签 break 触发 finally", () => {
    const src = `
      function f() {
        var log = [];
        outer: for (var i = 0; i < 3; i++) {
          try { break outer; } finally { log.push(i); }
        }
        return log;
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("switch 内 break 触发外层 finally", () => {
    const src = `
      function f() {
        var log = [];
        try {
          switch (1) { case 1: break; }
        } finally { log.push("f"); }
        return log;
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("finally 内 return 覆盖 break", () => {
    const src = `
      function f() {
        for (var i = 0; i < 3; i++) {
          try { break; } finally { return "done"; }
        }
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
