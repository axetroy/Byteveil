import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import { collectUsedOpcodes, executeFunction } from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * 数组 for-of 快路径循环步融合：
 * `array-index-step-branch` + `init-binding` + `accum-local(+)` 合并为
 * `array-index-accum-loop-step`。
 */

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("数组 for-of 快路径循环步融合", () => {
  it("for (const x of arr) s += x 合并为单条数组累加循环步", () => {
    const source = `function f(a) { let s = 0; for (const x of a) s += x; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("array-index-accum-loop-step");
    expect(irOps(source)).not.toContain("array-index-step-branch");
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.ARRAY_INDEX_ACCUM_LOOP_STEP)).toBe(true);
    expect(used.has(OP.ARRAY_INDEX_STEP_BRANCH)).toBe(false);
    expectVMMatchesNative(source, "f", [[1, 2, 3, 4]]);
  });

  it("let 绑定与参数累加也走融合且结果一致", () => {
    const letSource = `function f(a) { let s = 0; for (let x of a) s += x; return s; }`;
    expect(irOps(letSource)).toContain("array-index-accum-loop-step");
    expectVMMatchesNative(letSource, "f", [[10, 20]]);

    const paramSource = `function f(a, s) { for (const x of a) s += x; return s; }`;
    expect(irOps(paramSource)).toContain("array-index-accum-loop-step");
    expectVMMatchesNative(paramSource, "f", [[10, 20], 5]);
  });

  it("循环体不是单条累加时保留原迭代步", () => {
    const sources = [
      `function f(a) { let s = 0; for (const x of a) s += x * 2; return s; }`,
      `function f(a) { let s = 0; for (const x of a) { s += x; s += 1; } return s; }`,
      `function f(a) { let s = 0; for (const x of a) { if (x > 1) s += x; } return s; }`,
      `function f(a) { let s = 0; for (const x of a) s -= x; return s; }`,
    ];
    for (const source of sources) {
      expect(irOps(source)).not.toContain("array-index-accum-loop-step");
      expect(irOps(source)).toContain("array-index-step-branch");
    }
  });

  it("原型篡改 / 非数组回退慢路径且语义一致", () => {
    const source = `function f(a) { let s = 0; for (const x of a) s += x; return s; }`;
    // 普通数组走快路径；空数组、字符串元素、带空洞数组覆盖不同分支。
    const sparse: unknown[] = [];
    sparse[0] = 1;
    sparse[2] = 3;
    for (const args of [[[]], [[1, 2, 3]], [["a", "b"]], [sparse]]) {
      expectVMMatchesNative(source, "f", args);
    }
    // 篡改 Array.prototype[Symbol.iterator]：原生与 VM 都应走慢路径并得到相同结果。
    const tampered = `function f(a) {
      const original = Array.prototype[Symbol.iterator];
      Array.prototype[Symbol.iterator] = function* () { yield 7; yield 8; };
      try {
        let s = 0;
        for (const x of a) s += x;
        return s;
      } finally {
        Array.prototype[Symbol.iterator] = original;
      }
    }`;
    expectVMMatchesNative(tampered, "f", [[1, 2, 3]]);
  });

  it("valueOf 副作用、TDZ 与 const 写保护的抛错时机一致", () => {
    const cases: [string, unknown[]][] = [
      // valueOf 在累加时向数组追加元素：下一轮长度检查必须看到新元素。
      [
        `function f() {
          const a = [1, 2];
          let s = { valueOf() { if (a.length < 4) a.push(3); return 0; } };
          for (const x of a) s += x;
          return [String(s), a.length];
        }`,
        [],
      ],
      // 累加目标是 const：初始化绑定与索引自增后抛 TypeError。
      [
        `function f(a) {
          const c = 0;
          try { for (const x of a) c += x; return "no"; }
          catch (e) { return e.constructor.name; }
        }`,
        [[1, 2]],
      ],
      // 累加目标处于 TDZ：读槽先抛 ReferenceError。
      [
        `function f(a) {
          try { for (const x of a) s += x; }
          catch (e) { return e.constructor.name; }
          let s = 0;
        }`,
        [[1, 2]],
      ],
      // 循环变量为 const 且被当作累加目标：读取后写保护抛 TypeError。
      [
        `function f(a) {
          let s = 0;
          try { for (const x of a) x += x; return s; }
          catch (e) { return e.constructor.name; }
        }`,
        [[1, 2]],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("序列化往返与预解码后语义不变", () => {
    const source = `function f(a) { let s = 0; for (const x of a) s += x; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const decoded = decode(serialize(module));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    expect(executeFunction(predecoded, 0, { args: [[1, 2, 3]] })).toBe(6);
    expectVMMatchesNative(source, "f", [[1, 2, 3]]);
  });

  it("宽操作数下语义不变", () => {
    const decls = Array.from(
      { length: 260 },
      (_, k) => `let v${k} = ${k};`,
    ).join("");
    const use = Array.from({ length: 260 }, (_, k) => `s += v${k};`).join("");
    const source = `function f(a) { ${decls} let s = 0; ${use} s = 0; for (const x of a) s += x; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("array-index-accum-loop-step");
    expect(module.operandWidth).toBe(2);
    expect(collectUsedOpcodes(module).has(OP.ARRAY_INDEX_ACCUM_LOOP_STEP)).toBe(
      true,
    );
    validateModule(decode(serialize(module)));
    expectVMMatchesNative(source, "f", [[1, 2, 3]]);
  });
});
