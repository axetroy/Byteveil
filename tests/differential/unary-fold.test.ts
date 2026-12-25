/**
 * 差分：一元常量折叠与常量传播联动。
 *
 * 锁定：
 * - `!` / `typeof` / `void` / 一元 `+` / `-` / `~` 作用于常量字面量或已知常量绑定
 *   时在编译期折叠，IR 不再残留 unary 指令；
 * - 结果与原生逐位一致（含 -0、NaN、Infinity、BigInt、字符串 / null / undefined）；
 * - 可能抛错（`+1n`）或触发对象转换副作用的情形保留运行期求值，抛错类型与时机不变；
 * - `void` 不吞掉操作数里的副作用。
 */
import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
import { executeFunction } from "@byteveil/core/advanced";

type Outcome = { value?: unknown; error?: string };

function outcome(run: () => unknown): Outcome {
  try {
    return { value: run() };
  } catch (error) {
    return {
      error: (error as { constructor?: { name?: string } })?.constructor?.name,
    };
  }
}

function expectMatchesNative(
  source: string,
  name = "f",
  args: unknown[] = [],
): Outcome {
  const nativeFn = new Function(`${source}\nreturn ${name};`)() as (
    ...a: unknown[]
  ) => unknown;
  const native = outcome(() => nativeFn(...args));
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  const vm = outcome(() => executeFunction(module, 0, { args }));
  expect(vm).toEqual(native);
  return vm;
}

function ops(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("差分：一元常量折叠", () => {
  it("字面量一元运算在 IR 层折叠，结果与原生一致", () => {
    const cases: [string, unknown][] = [
      [`function f() { return !"x"; }`, false],
      [`function f() { return !"0"; }`, false],
      [`function f() { return !0; }`, true],
      [`function f() { return typeof 1; }`, "number"],
      [`function f() { return typeof null; }`, "object"],
      [`function f() { return typeof 1n; }`, "bigint"],
      [`function f() { return void 0; }`, undefined],
      [`function f() { return +"42"; }`, 42],
      [`function f() { return -"3"; }`, -3],
      [`function f() { return ~(-1); }`, 0],
      [`function f() { return -10n; }`, -10n],
      [`function f() { return ~1n; }`, -2n],
    ];
    for (const [source, expected] of cases) {
      expect(ops(source)).not.toContain("unary");
      expect(expectMatchesNative(source).value).toEqual(expected);
    }
  });

  it("复合常量表达式整条折叠，不再残留二元 / 一元指令", () => {
    const source = `function f() { return !"x" + (typeof 1) + (1 + 2 * 3); }`;
    expect(ops(source)).not.toContain("unary");
    expect(expectMatchesNative(source)).toEqual({ value: "falsenumber7" });
  });

  it("已知常量绑定上的一元运算也折叠", () => {
    const source = `function f() {
      const K = 5;
      return !K + ":" + (typeof K) + ":" + -K + ":" + ~K;
    }`;
    expect(ops(source)).not.toContain("unary");
    expect(expectMatchesNative(source)).toEqual({
      value: "false:number:-5:-6",
    });
  });

  it("负零、NaN、Infinity 与 BigInt 边界保持原生语义", () => {
    const cases: [string, unknown][] = [
      [`function f() { const z = -0; return 1 / z; }`, -Infinity],
      [`function f() { return Object.is(-0, -0); }`, true],
      [`function f() { return Object.is(-0, 0); }`, false],
      [`function f() { return +undefined; }`, Number.NaN],
      [`function f() { return -null; }`, -0],
      [`function f() { const x = 0; return 1 / -x; }`, -Infinity],
      [`function f() { return ~(-1); }`, 0],
    ];
    for (const [source, expected] of cases) {
      const vm = expectMatchesNative(source);
      expect(vm.value).toEqual(expected);
      if (typeof expected === "number" && Object.is(expected, -0)) {
        expect(Object.is(vm.value, -0)).toBe(true);
      }
    }
  });

  it("保留运行时抛错与 RegExp 转换语义", () => {
    expect(
      expectMatchesNative(
        `function f() { try { return +1n; } catch (e) { return e.constructor.name; } }`,
      ),
    ).toEqual({ value: "TypeError" });
    // 未折叠的 RegExp 转换仍由运行期完成（结果为 NaN，而不是编译期崩掉）。
    expect(expectMatchesNative(`function f() { return +/1/; }`)).toEqual({
      value: Number.NaN,
    });
    // typeof / ! / void 不触发对象转换，仍可安全折叠。
    expect(expectMatchesNative(`function f() { return typeof /1/; }`)).toEqual({
      value: "object",
    });
  });

  it("void 不删除操作数中的副作用", () => {
    const source = `function f() {
      let n = 0;
      const r = void (n++);
      return [r === undefined, n];
    }`;
    expect(expectMatchesNative(source)).toEqual({ value: [true, 1] });
  });

  it("函数参数与动态值不走常量折叠，但语义仍一致", () => {
    const source = `function f(x) { return [typeof x, !x, ~x, -x, +x]; }`;
    for (const arg of [0, -0, 1, "3", null, undefined, true, 2n]) {
      expectMatchesNative(source, "f", [arg]);
    }
  });
});
