import { describe, expect, it } from "vitest";

import { native, runVM, expectVM } from "./helpers.js";

describe("switch / break / continue", () => {
  it("switch 基本匹配", () => {
    const src = `
      function f(n) {
        switch (n) {
          case 1: return "a";
          case 2: return "b";
          default: return "c";
        }
      }`;
    for (const n of [1, 2, 3]) {
      expect(runVM(src, "f", [n])).toBe(native(src, "f", [n]));
    }
  });

  it("switch 穿透 + break", () => {
    const src = `
      function f(n) {
        var s = "";
        switch (n) {
          case 1: s += "a";
          case 2: s += "b"; break;
          default: s += "c";
        }
        return s;
      }`;
    for (const n of [1, 2, 3]) {
      expect(runVM(src, "f", [n])).toBe(native(src, "f", [n]));
    }
  });

  it("for 中的 break", () => {
    const src = `
      function f(n) {
        var s = 0;
        for (var i = 0; i < 10; i++) {
          if (i === n) break;
          s += i;
        }
        return s;
      }`;
    for (const n of [0, 3, 10]) {
      expect(runVM(src, "f", [n])).toBe(native(src, "f", [n]));
    }
  });

  it("for 中的 continue", () => {
    const src = `
      function f(n) {
        var s = 0;
        for (var i = 0; i < n; i++) {
          if (i % 2 === 0) continue;
          s += i;
        }
        return s;
      }`;
    for (const n of [0, 5, 10]) {
      expect(runVM(src, "f", [n])).toBe(native(src, "f", [n]));
    }
  });

  it("while 中的 break / continue", () => {
    const src = `
      function f(n) {
        var i = 0; var s = 0;
        while (i < n) {
          i++;
          if (i === 2) continue;
          if (i > 4) break;
          s += i;
        }
        return s;
      }`;
    expect(runVM(src, "f", [10])).toBe(native(src, "f", [10]));
  });

  it("switch 中的 break 只退出 switch", () => {
    const src = `
      function f() {
        var s = 0;
        for (var i = 0; i < 3; i++) {
          switch (i) {
            case 0: s += 1; break;
            default: s += 10;
          }
        }
        return s;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("default 居中 + fallthrough", () => {
    const src = `
      function f() {
        switch (2) {
          default: var r = "d";
          case 1: r += "1";
          case 2: r += "2";
        }
        return r;
      }`;
    // switch(2) 命中 case 2，default 不执行；var r 提升为 undefined。
    expectVM(src, "f", "undefined2");
  });
});
