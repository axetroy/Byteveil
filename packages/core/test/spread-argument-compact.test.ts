import { describe, expect, it } from "vitest";

import { compile, decode, disassemble, serialize } from "@byteveil/core";
import { execute } from "@byteveil/core/advanced";

import { expectVM, runVM, native } from "./helpers.js";

describe("含展开参数数组的紧凑编码（ARRAY_PUSH）", () => {
  it("非展开元素用 array-push，省掉长度读取与 set-property", () => {
    const src = `function f(a){ return [a, ...[1, 2], 3]; }`;
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    expect(disassemble(module)).toContain("ARRAY_PUSH");
    expect(module.code.length).toBeLessThan(100);
  });

  it("展开空数组", () => {
    expect(runVM(`function f(a){ return [...a, 1].length; }`, "f", [[]])).toBe(
      native(`function f(a){ return [...a, 1].length; }`, "f", [[]]),
    );
  });

  it("多个展开段与普通元素混合", () => {
    expect(
      runVM(`function f(a, b){ return [...a, ...b, 9]; }`, "f", [[1], [2, 3]]),
    ).toEqual(
      native(`function f(a, b){ return [...a, ...b, 9]; }`, "f", [[1], [2, 3]]),
    );
  });

  it("new 与混合参数和展开", () => {
    expect(
      runVM(
        `function f(a){ return new Date(2020, ...a).getFullYear(); }`,
        "f",
        [[0, 1]],
      ),
    ).toBe(
      native(
        `function f(a){ return new Date(2020, ...a).getFullYear(); }`,
        "f",
        [[0, 1]],
      ),
    );
  });

  it("空位元素保留 undefined", () => {
    expectVM(
      `function f(){ var a = [1, , 3]; return [0 in a, 1 in a, 2 in a, a.length]; }`,
      "f",
      [true, false, true, 3],
    );
  });

  it("Opcode 随机化后 ARRAY_PUSH 仍可执行", () => {
    const { module } = compile(
      `function f(){ return Math.max(1, ...[2,3]); }`,
      {
        functionName: "f",
      },
    );
    expect(
      execute(decode(serialize({ ...module, seed: 2026 })), {
        args: [],
      }),
    ).toBe(3);
  });
});
