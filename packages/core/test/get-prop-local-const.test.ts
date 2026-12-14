import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * `GET_PROPERTY_LOCAL_CONST`：从局部槽位读常量键属性的融合。
 *
 * `obj.a` 原本是 `LOAD_LOCAL obj; GET_PROPERTY_CONST a`（6 字节、两次分发），
 * 融合后一条 5 字节指令，接收者不再绕操作数栈。运行时逐项保留展开形态的
 * 顺序：读槽（TDZ）→ null/undefined 检查 → 私有成员校验 → Reflect.get。
 */

function ops(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("局部槽位常量键属性读取融合", () => {
  it("obj.a 融合，且不再有 load-local + get-property-const 成对出现", () => {
    const source = `function f(obj) { return obj.a; }`;
    expect(ops(source)).toContain("get-property-local-const");
    expect(ops(source)).not.toContain("get-property-const");
  });

  it("键非常量时不融合", () => {
    for (const source of [
      `function f(obj, key) { return obj[key]; }`,
      `function f(obj) { return obj[obj.a]; }`,
    ]) {
      expect(ops(source)).not.toContain("get-property-local-const");
    }
  });

  it("接收者是临时槽位时也融合，字面量接收者不融合", () => {
    // 逻辑表达式的结果先落临时槽，随后 obj.a 仍是一条融合指令。
    expect(ops(`function f(obj) { return (obj || {}).a; }`)).toContain(
      "get-property-local-const",
    );
    expect(ops(`function f() { return ({ a: 1 }).a; }`)).not.toContain(
      "get-property-local-const",
    );
  });

  it("语义与原生一致（含 getter、原始值、原型链、私有字段）", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(o) { return o.a + o.b.c + o.d[0]; }`,
        [{ a: 1, b: { c: 2 }, d: [3] }],
      ],
      [`function f(o) { return o.a; }`, ["primitive"]],
      [
        `function f(o) { try { return o.a; } catch (e) { return e.constructor.name; } }`,
        [null],
      ],
      [
        `function f(o) { try { return o.a; } catch (e) { return e.constructor.name; } }`,
        [undefined],
      ],
      [
        `function f(o) {
          let calls = 0;
          const obj = { get a() { calls++; return 7; } };
          return [obj.a, obj.a, calls];
        }`,
        [],
      ],
      [
        `function f(o) {
          let self = null;
          const obj = { x: 1, get a() { return self === this ? "self" : this.x; } };
          self = obj;
          return obj.a;
        }`,
        [],
      ],
      [
        `function f() {
          class C { #x = 42; get x() { return this.#x; } }
          const c = new C();
          return c.x;
        }`,
        [],
      ],
      // TDZ：读槽先检查。
      [
        `function f() { try { return x.a; } catch (e) { return e.constructor.name; } let x = { a: 1 }; }`,
        [],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });
});
