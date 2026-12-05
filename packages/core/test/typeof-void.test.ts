import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("typeof / void", () => {
  it("typeof 与原生一致", () => {
    const src = `function f(x) { return typeof x; }`;
    const cases: Array<[unknown, string]> = [
      [1, "number"],
      ["s", "string"],
      [true, "boolean"],
      [undefined, "undefined"],
      [null, "object"],
      [{}, "object"],
    ];
    for (const [value, expected] of cases) {
      expectVM(src, "f", expected, [value]);
    }
  });

  it("void 返回 undefined", () => {
    const src = `function f() { return void 0; }`;
    expectVM(src, "f", undefined);
  });
});
