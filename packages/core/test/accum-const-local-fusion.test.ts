import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * `*_CONST_ACCUM_LOCAL`：右操作数为编译期常量的算术赋值融合。
 *
 * `s += "x"` 的展开形态是 `LOAD_LOCAL s; ADD_CONST "x"; STORE_LOCAL s`
 * （9 字节、三次分发），融合后是一条 5 字节指令。运行时必须逐项保留
 * STORE_LOCAL 的检查顺序：读槽（TDZ）→ 计算（可能触发用户 valueOf）→
 * constant / fnNameBinding / tdz 检查 → 写回。
 */

function ops(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

function accumConstOps(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions
      .filter((instruction) => instruction.op === "accum-const-local")
      .map((instruction) =>
        instruction.op === "accum-const-local" ? instruction.operator : "",
      ),
  );
}

describe("常量累加融合", () => {
  it("s += 常量融合成 accum-const-local，不再有 store-local 尾随", () => {
    // 循环体内会被进一步融合成 accum-const-loop-step（见循环步测试），
    // 这里用单条语句验证 accum-const-local 本身的形状。
    const source = `function f(a) { let s = a; s += "x"; return s; }`;
    const all = ops(source);
    expect(all).toContain("accum-const-local");
    expect(accumConstOps(source)).toEqual(["+"]);
    const { ir } = compile(source, { functionName: "f", sourceType: "script" });
    expect(
      ir.blocks.some((b) =>
        b.instructions.some((i) => i.op === "accum-const-local"),
      ),
    ).toBe(true);
    // 循环内的常量累加则继续融合为单条循环步指令。
    const loopSource = `function f(n) { let s = ""; for (let i = 0; i < n; i++) s += "x"; return s; }`;
    expect(ops(loopSource)).toContain("accum-const-loop-step");
  });

  it("五种算术赋值各自带上原运算符", () => {
    // 初值用参数，避免常量传播把整个赋值折叠掉。
    const cases: [string, string][] = [
      [`function f(a) { let s = a; s += 2; return s; }`, "+"],
      [`function f(a) { let s = a; s -= 3; return s; }`, "-"],
      [`function f(a) { let s = a; s *= 4; return s; }`, "*"],
      [`function f(a) { let s = a; s /= 5; return s; }`, "/"],
      [`function f(a) { let s = a; s %= 6; return s; }`, "%"],
    ];
    for (const [source, operator] of cases) {
      expect(accumConstOps(source)).toEqual([operator]);
      expect(ops(source)).not.toContain("store-local");
      expectVMMatchesNative(source, "f", [20]);
    }
  });

  it("右值是另一个槽位时不走常量融合", () => {
    for (const source of [
      `function f(a, b) { let s = a; s += b; return s; }`,
      `function f(a) { let s = 1; s += a; return s; }`,
    ]) {
      expect(ops(source)).not.toContain("accum-const-local");
      expect(ops(source)).toContain("accum-local");
    }
  });

  it("结果被外层使用时不融合", () => {
    for (const source of [
      `function f() { let s = 1; const y = (s += 2); return [s, y]; }`,
      `function f() { let s = 1; return (s += 2) * 3; }`,
    ]) {
      expect(ops(source)).not.toContain("accum-const-local");
    }
  });

  it("求值顺序、TDZ 与抛错时机与原生一致", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(n) { let s = ""; for (let i = 0; i < n; i++) s += "x"; return s; }`,
        [50],
      ],
      [`function f() { let s = "5"; s += 1; return s; }`, []],
      [`function f() { let s = 1; s += "2"; return s; }`, []],
      [`function f() { let s = 1n; s += 2n; return String(s); }`, []],
      [`function f() { let s = 4; s /= 0; return String(s); }`, []],
      [`function f() { let s = 4; s %= 0; return String(s); }`, []],
      // valueOf 调用次数与展开形态一致，且抛错时不写回。
      [
        `function f() {
          let calls = 0;
          let s = { valueOf() { calls++; return 2; } };
          s += 1;
          return [calls, s];
        }`,
        [],
      ],
      [
        `function f() {
          let s = { valueOf() { throw new RangeError("boom"); } };
          try { s += 1; } catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      // const 赋值的 TypeError 必须在 valueOf 之后才抛。
      [
        `function f() {
          let calls = 0;
          const c = { valueOf() { calls++; return 1; } };
          try { c += 1; } catch (e) { return e.constructor.name + ":" + calls; }
        }`,
        [],
      ],
      // TDZ：读槽先检查。
      [
        `function f() { try { s += 1; } catch (e) { return e.constructor.name; } let s = 5; return s; }`,
        [],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });
});
