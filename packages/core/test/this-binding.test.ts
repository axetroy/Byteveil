import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("this 绑定与方法调用", () => {
  it("读取 this 属性", () => {
    const src = `function f() { return this.x; }`;
    expectVM(src, "f", 5, [], { x: 5 });
  });

  it("方法调用保留 this", () => {
    const src = `function f(o) { return o.getX(); }`;
    const obj = {
      x: 7,
      getX: function () {
        return this.x;
      },
    };
    expectVM(src, "f", 7, [obj]);
  });

  it("sloppy 普通调用 this 为全局对象", () => {
    const src = `function f() { return (function () { return this; })() === globalThis; }`;
    expectVM(src, "f", true);
  });

  it("strict 普通调用 this 为 undefined", () => {
    const src = `function f() { "use strict"; return this === undefined; }`;
    expectVM(src, "f", true);
  });

  it("strict 内普通函数 this 为 undefined", () => {
    const src = `function f() { "use strict"; return (function () { return this; })() === undefined; }`;
    expectVM(src, "f", true);
  });

  it("脚本级 use strict 同样使函数内的 this 为 undefined", () => {
    const src = `"use strict"; function f() { return (function () { return this; })() === undefined; }`;
    expectVM(src, "f", true);
  });
});
