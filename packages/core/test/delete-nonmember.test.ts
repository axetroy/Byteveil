import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("delete 非成员表达式", () => {
  it("delete 标识符返回 false", () => {
    const src = `function f() { var a = 1; return delete a; }`;
    expectVM(src, "f", false);
  });

  it("delete 非成员表达式返回 true", () => {
    const src = `function f() { return delete (1 + 2); }`;
    expectVM(src, "f", true);
  });

  it("delete 成员表达式仍生效", () => {
    const src = `function f(o) { return delete o.x; }`;
    expectVM(src, "f", true, [{ x: 1 }]);
  });

  it("delete 数组元素", () => {
    const src = `function f(a) { delete a[0]; return a.length; }`;
    expectVM(src, "f", 2, [[1, 2]]);
  });
});
