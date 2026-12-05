import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("数组空位（elision）", () => {
  it("length 保留空位", () => {
    const src = `function f() { return [1, , 3].length; }`;
    expectVM(src, "f", 3);
  });

  it("for...in 跳过空位", () => {
    const src = `function f() { var a = [1, , 3]; var r = []; for (var k in a) r.push(k); return r; }`;
    expectVM(src, "f", ["0", "2"]);
  });

  it("for...of 产出 undefined", () => {
    const src = `function f() { var r = []; for (var v of [1, , 3]) r.push(v); return r; }`;
    expectVM(src, "f", [1, undefined, 3]);
  });

  it("全空位", () => {
    const src = `function f() { return [, ,].length; }`;
    expectVM(src, "f", 2);
  });
});
