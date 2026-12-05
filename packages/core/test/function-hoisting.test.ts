import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("函数声明提升", () => {
  it("声明前调用函数", () => {
    const src = `function f() { return g(); function g() { return 1; } }`;
    expectVM(src, "f", 1);
  });

  it("标签模板 + 后置函数声明", () => {
    const src = `function f() { return tag\`a\${1}b\`; function tag(s, v) { return s[0] + v + s[2]; } }`;
    expectVM(src, "f", "a1undefined");
  });
});
