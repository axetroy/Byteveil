import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * 算术赋值累加融合（IR `accum-local` → `*LocalToAccAndStore` /
 * `*ConstToAccAndStore` 超级指令）。
 *
 * 语句位置的 `s += i` 原本是 `add-locals s i; store-local s`（5B + 3B，两次
 * 分发）。优化器把「`*-locals a b` + `store-local a`」融合成一条 5B 指令，
 * 少一次分发且结果不再经过操作数栈。
 *
 * 运行时必须完整保留 STORE_LOCAL 的检查顺序：读两个槽（TDZ 检查）→ 计算
 * （可能触发用户 valueOf）→ constant / fnNameBinding / tdz 检查 → 写回。
 * 顺序换了会改变抛错时机（例如 const 赋值的 TypeError 必须在 valueOf 之后）。
 */

function ops(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

function accumOps(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions
      .filter((instruction) => instruction.op === "accum-local")
      .map((instruction) =>
        instruction.op === "accum-local" ? instruction.operator : "",
      ),
  );
}

describe("算术赋值累加融合", () => {
  it("循环里的 s += i 进一步融合成循环步超级指令，且不再有 store-local 尾随", () => {
    const source = `function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }`;
    const { ir } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const fused = ir.blocks.find(
      (b) =>
        b.instructions.length === 1 &&
        b.instructions[0]?.op === "loop-plan" &&
        b.terminator.op === "jump",
    );
    expect(fused).toBeDefined();
    expect(fused!.instructions[0]).toMatchObject({
      op: "loop-plan",
      kind: "accum-local",
      operator: "+",
    });
    expect(accumOps(source)).toEqual([]);
  });

  it("五种算术赋值各自带上原运算符", () => {
    // 右操作数必须是另一个槽位；编译期常量走 binary-const，不产生 accum-local。
    const cases: [string, string][] = [
      [`function f(a, b) { let s = a; s += b; return s; }`, "+"],
      [`function f(a, b) { let s = a; s -= b; return s; }`, "-"],
      [`function f(a, b) { let s = a; s *= b; return s; }`, "*"],
      [`function f(a, b) { let s = a; s /= b; return s; }`, "/"],
      [`function f(a, b) { let s = a; s %= b; return s; }`, "%"],
    ];
    for (const [source, operator] of cases) {
      expect(accumOps(source)).toEqual([operator]);
      expect(ops(source)).not.toContain("store-local");
    }
  });

  it("值被外层表达式使用时不融合", () => {
    // 复合赋值的结果要留在栈上给外层用，此时 store-local 前还有 dup。
    for (const source of [
      `function f() { let s = 1; const y = (s += 2); return [s, y]; }`,
      `function f() { let s = 1; return (s += 2) * 3; }`,
      `function f() { let s = 1; return [s += 2, s]; }`,
    ]) {
      expect(ops(source)).not.toContain("accum-local");
    }
  });

  it("逗号表达式丢弃值的位置仍然融合", () => {
    expect(
      ops(`function f(a, b) { let s = a; return (s += b, s * 10); }`),
    ).toContain("accum-local");
  });

  it("const 赋值保留 TypeError，且在操作数的 valueOf 之后才抛", () => {
    const source = `function f(b) {
      let calls = 0;
      const c = { valueOf() { calls++; return 1; } };
      try { c += b; } catch (e) { return e.constructor.name + ":" + calls; }
    }`;
    expect(accumOps(source)).toEqual(["+"]);
    expectVMMatchesNative(source, "f", [1]);
  });

  it("求值顺序、TDZ 与抛错时机与原生一致", () => {
    const cases = [
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }`,
      `function f() { let s = "a"; s += "b"; return s; }`,
      `function f() { let s = "5"; s += 1; return s; }`,
      `function f() { let s = 1; s += "2"; return s; }`,
      `function f() { let s = 10; s -= 3; s *= 2; s /= 4; s %= 3; return s; }`,
      `function f() { let s = 1n; s += 2n; return String(s); }`,
      `function f() { let s = 4; s /= 0; return String(s); }`,
      `function f() { let s = 4; s %= 0; return String(s); }`,
      // 两侧各自的 valueOf 都只调用一次（用 let，const 赋值由上面的用例覆盖）。
      `function f() {
        let aCalls = 0, bCalls = 0;
        let a = { valueOf() { aCalls++; return 2; } };
        const b = { valueOf() { bCalls++; return 3; } };
        a += b;
        return [aCalls, bCalls, a];
      }`,
      // valueOf 抛错时不得写回。
      `function f() {
        let a = { valueOf() { throw new RangeError("boom"); } };
        try { a += 1; } catch (e) { return e.constructor.name; }
      }`,
      // TDZ：读侧先检查。
      `function f() { try { s += 1; } catch (e) { return e.constructor.name; } let s = 5; return s; }`,
      // 同槽累加与闭包捕获。
      `function f() { let s = 3; s += s; return s; }`,
      `function f() {
        let s = 0;
        const gs = [];
        for (let i = 0; i < 3; i++) { s += i; gs.push(() => s); }
        return gs.map((g) => g());
      }`,
    ];
    for (const source of cases) {
      expectVMMatchesNative(source, "f", source.includes("(n)") ? [50] : []);
    }
  });
});
