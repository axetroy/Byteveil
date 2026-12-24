import { describe, expect, it } from "vitest";

import {
  AcornParserAdapter,
  collectFunctions,
  compile,
  functionName,
} from "@byteveil/core";
import {
  compileRegisterFunctionNodes,
  executeFunction,
} from "@byteveil/core/advanced";

import { native, runVM } from "./helpers.js";

/** 模块常量池里没有以 dead- 开头的死分支字符串。 */
function expectNoDeadConstants(source: string): void {
  const { module } = compile(source, {
    functionName: "f",
    sourceType: "script",
  });
  const dead = module.constants.filter(
    (value) => typeof value === "string" && value.startsWith("dead-"),
  );
  expect(dead).toEqual([]);
}

describe("构建期常量短路（字面量条件）", () => {
  it("字面量三元表达式只编译被选中的分支，不建临时槽", () => {
    const source = `function f() {
      return true ? "live" : "dead-branch";
    }`;
    const { ir } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(ir.blocks).toHaveLength(1);
    expect(
      ir.blocks[0]!.instructions.map((instruction) => instruction.op),
    ).toEqual(["push-const"]);
    expectNoDeadConstants(source);
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe("live");
  });

  it("字面量逻辑运算只编译被选中的操作数", () => {
    const source = `function f() {
      return [
        false && "dead-and",
        true && "right",
        0 || "fallback",
        1 || "dead-or",
        null ?? "nullish",
        0 ?? "dead-nullish",
        1n ? "big" : "dead-big",
        0n && "dead-bigand",
        "" || "empty",
      ].join("|");
    }`;
    expectNoDeadConstants(source);
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe(
      "false|right|fallback|1|nullish|0|big|0|empty",
    );
  });

  it("嵌套字面量条件同样逐层消去死分支", () => {
    const source = `function f(x) {
      return (1 ? (0 ? "dead-a" : "b") : "dead-c") + x;
    }`;
    const { ir } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(ir.blocks).toHaveLength(1);
    expectNoDeadConstants(source);
    for (const x of ["1", "z"]) {
      expect(runVM(source, "f", [x])).toBe(native(source, "f", [x]));
      expect(runVM(source, "f", [x])).toBe(`b${x}`);
    }
  });

  it("正则字面量是对象，不按 primitive 常量折叠", () => {
    const source = `function f() {
      const ok = /a/ ? "yes" : "no";
      return ok + ":" + (/a/.test("a") ? 1 : 0);
    }`;
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe("yes:1");
  });
});

describe("函数表可达性裁剪", () => {
  it("死分支里的函数表达式不进入函数表与常量池", () => {
    const source = `function f() {
      return true ? "ok" : (() => { throw new Error("dead-call"); })();
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions).toHaveLength(1);
    expectNoDeadConstants(source);
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe("ok");
  });

  it("从未被引用的嵌套函数声明不创建闭包也不进入函数表", () => {
    const source = `function f() {
      function unused() {
        return "dead-fn";
      }
      return "live";
    }`;
    const { module, ir } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions).toHaveLength(1);
    expect(ir.hasNestedFunction).toBe(false);
    expectNoDeadConstants(source);
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe("live");
  });

  it("块级函数声明保守保留，作用域与提升语义不变", () => {
    const source = `function f(a) {
      if (a) {
        function inner() {
          return "inner";
        }
        return inner();
      }
      return typeof inner;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions.length).toBeGreaterThan(1);
    for (const a of [1, 0]) {
      expect(runVM(source, "f", [a])).toBe(native(source, "f", [a]));
    }
    expect(runVM(source, "f", [1])).toBe("inner");
    expect(runVM(source, "f", [0])).toBe("undefined");
  });

  it("被引用 / 提升 / 赋值 / typeof 的嵌套函数保留且语义一致", () => {
    const source = `function f() {
      const a = hoisted();
      function hoisted() {
        return "hoisted";
      }
      const fn = () => "arrow";
      function reassigned() {
        return 1;
      }
      reassigned += 1;
      function typed() {
        return 2;
      }
      return (
        a +
        "|" +
        fn() +
        "|" +
        typeof reassigned +
        "|" +
        typeof typed
      );
    }`;
    const { module, ir } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions).toHaveLength(5);
    expect(ir.hasNestedFunction).toBe(true);
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe("hoisted|arrow|string|function");
  });

  it("类构造器 / 方法 / 访问器沿函数引用保持可达", () => {
    const source = `function f() {
      class A {
        constructor() {
          this.base = "c";
        }
        m() {
          return "m";
        }
        static s() {
          return "s";
        }
        get x() {
          return "x";
        }
      }
      const a = new A();
      return a.base + a.m() + A.s() + a.x;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions.length).toBeGreaterThan(1);
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe("cmsx");
  });

  it("死分支里的类及方法被整体裁剪", () => {
    const source = `function f() {
      if (false) {
        class Dead {
          m() {
            return "dead-method";
          }
        }
        return new Dead().m();
      }
      return "live";
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions).toHaveLength(1);
    expectNoDeadConstants(source);
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe("live");
  });

  it("多目标合并编译时裁剪后函数编号仍连续且各自可执行", async () => {
    const source = `function f() {
      function dead() {
        return "dead-f";
      }
      return () => "F";
    }
    function g() {
      return () => "G";
    }`;
    const { ast } = new AcornParserAdapter().parse(source, {
      sourceType: "script",
      ecmaVersion: "latest",
      preserveComments: true,
    });
    const fns = collectFunctions(ast);
    const targets = fns.filter(
      (fn) => functionName(fn) === "f" || functionName(fn) === "g",
    );
    const result = compileRegisterFunctionNodes(targets);
    // 每个目标只保留根函数 + 被返回的箭头闭包：f 的 dead 被裁掉。
    expect(result.module.functions).toHaveLength(4);
    expect(result.targets.map((target) => target.functionId)).toEqual([0, 2]);
    const first = executeFunction(
      result.module,
      result.targets[0]!.functionId,
      {
        args: [],
      },
    ) as () => string;
    const second = executeFunction(
      result.module,
      result.targets[1]!.functionId,
      { args: [] },
    ) as () => string;
    expect(first()).toBe("F");
    expect(second()).toBe("G");
  });
});
