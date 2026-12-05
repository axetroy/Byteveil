import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("函数声明提升", () => {
  it("声明前调用函数", () => {
    const src = `function f() { return g(); function g() { return 1; } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("标签模板 + 后置函数声明", () => {
    const src = `function f() { return tag\`a\${1}b\`; function tag(s, v) { return s[0] + v + s[2]; } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});

describe("数组空位（elision）", () => {
  it("length 保留空位", () => {
    const src = `function f() { return [1, , 3].length; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("for...in 跳过空位", () => {
    const src = `function f() { var a = [1, , 3]; var r = []; for (var k in a) r.push(k); return r; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("for...of 产出 undefined", () => {
    const src = `function f() { var r = []; for (var v of [1, , 3]) r.push(v); return r; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("全空位", () => {
    const src = `function f() { return [, ,].length; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});

describe("生成器 return", () => {
  it("return 结束生成器", () => {
    const src = `
      function f() {
        function* g() { yield 1; yield 2; }
        var it = g(); it.next(); return it.return(9).value;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});

describe("this 绑定（sloppy / strict）", () => {
  it("sloppy 普通调用 this 为全局对象", () => {
    const src = `function f() { return (function () { return this; })() === globalThis; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("strict 普通调用 this 为 undefined", () => {
    const src = `function f() { "use strict"; return this === undefined; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("strict 内普通函数 this 为 undefined", () => {
    const src = `function f() { "use strict"; return (function () { return this; })() === undefined; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
