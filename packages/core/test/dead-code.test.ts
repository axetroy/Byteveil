import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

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
