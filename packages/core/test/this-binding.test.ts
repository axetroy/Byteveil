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
});
