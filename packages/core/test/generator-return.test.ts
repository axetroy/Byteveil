import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("生成器 return", () => {
  it("return 结束生成器", () => {
    const src = `
      function f() {
        function* g() { yield 1; yield 2; }
        var it = g(); it.next(); return it.return(9).value;
      }`;
    expectVM(src, "f", 9);
  });
});
