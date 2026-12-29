import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * `GET_PROPERTY_LOCAL_DYNAMIC`：`obj[key]` 的动态键属性读取融合。
 *
 * 原本是 `LOAD_LOCAL obj; LOAD_LOCAL key; GET_PROPERTY`（三条指令、三次分发），
 * 融合后一条 5 字节指令，接收者与键都不经操作数栈。运行时保持展开形态的
 * 顺序：读对象槽（TDZ）→ 读键槽（TDZ）→ null/undefined 检查 → 私有成员校验
 * → 键控读取。平坦帧（裸值数组）直接读槽，无 Cell 解引用。
 */

function ops(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("局部槽位动态键属性读取融合", () => {
  it("obj[key] 融合为 get-property-local-dynamic", () => {
    const source = `function f(obj, key) { return obj[key]; }`;
    const list = ops(source);
    expect(list).toContain("get-property-local-dynamic");
    expect(list).not.toContain("get-property");
  });

  it("接收者或键不是两个相邻局部槽位时不融合", () => {
    expect(ops(`function f(obj) { return obj[0]; }`)).not.toContain(
      "get-property-local-dynamic",
    );
    expect(ops(`function f(obj, k) { return obj[k + "x"]; }`)).not.toContain(
      "get-property-local-dynamic",
    );
  });

  it("带 let 的循环仍保持平坦帧，语义与原生一致", () => {
    const source = `function f(obj, key) {
      let s = 0;
      for (let i = 0; i < 3; i++) s += obj[key];
      return s;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions[0]!.flags & 1024).not.toBe(0);
    expectVMMatchesNative(source, "f", [{ x: 4 }, "x"]);
  });

  it("语义与原生一致（含 getter、键转换顺序、异常、TDZ）", () => {
    const cases: [string, unknown[]][] = [
      [`function f(obj, key) { return obj[key]; }`, [{ a: 1, b: 2 }, "a"]],
      [`function f(obj, key) { return obj[key]; }`, ["primitive", 1]],
      [
        `function f(obj, key) {
          const log = [];
          const k = { toString() { log.push("key"); return "x"; } };
          const o = { get x() { log.push("get"); return 7; } };
          const v = o[k];
          return [v, log.join(",")];
        }`,
        [],
      ],
      [
        `function f(obj, key) { try { return obj[key]; } catch (e) { return e.constructor.name; } }`,
        [null, "x"],
      ],
      [
        `function f(obj, key) { try { return obj[key]; } catch (e) { return e.constructor.name; } }`,
        [undefined, "x"],
      ],
      [
        `function f(obj) {
          try { return obj[key]; } catch (e) { return e.constructor.name; }
          let key = "x";
        }`,
        [{ x: 1 }],
      ],
      [
        `function f(obj, key) {
          let o = obj;
          let k = key;
          let calls = 0;
          const p = new Proxy(o, { get(t, prop, r) { calls++; return Reflect.get(t, prop, r); } });
          const v = p[k];
          return [v, calls];
        }`,
        [{ a: 5 }, "a"],
      ],
      [`function f(obj, key) { return obj[key]; }`, [{ __bvP1: 9 }, "__bvP1"]],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });
});
