/**
 * 小函数自递归内联与常量实参特化。
 *
 * 入口函数体内的直接自调用保留「先解析被调用者、再求值实参」的求值顺序，
 * 仅插入 `guard-self-callee`：被调用者仍是入口函数句柄时走内联路径（复制一份
 * 函数体、返回值写入结果槽），否则走原始普通调用。实参全为字面量常量时直接
 * 写常量槽，后续常量传播把被内联体里的常量分支折叠掉。
 */
import { describe, expect, it } from "vitest";

import {
  AcornParserAdapter,
  OP,
  collectFunctions,
  compile,
  compileFunctionNodes,
  decode,
  disassemble,
  serialize,
  validateModule,
} from "@byteveil/core";
import {
  collectUsedOpcodes,
  createExecutor,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

function compileIR(source: string, name = "f") {
  return compile(source, { functionName: name, sourceType: "script" });
}

function irOps(source: string, name = "f"): string[] {
  const { ir } = compileIR(source, name);
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

function guardCount(source: string, name = "f"): number {
  return irOps(source, name).filter((op) => op === "guard-self-callee").length;
}

const GLOBAL_LEX_KEY = Symbol.for("byteveil.realm.globalLex");
const GLOBAL_LEX_VERSION = Symbol.for("byteveil.realm.globalLexVersion");

/** 构造带全局词法绑定的宿主全局对象，用于验证守卫慢路径。 */
function globalsWithLexical(
  entries: ReadonlyArray<
    [string, { value: unknown; initialized: boolean; tdz?: boolean }]
  >,
): object {
  const lex = new Map<string, unknown>() as Map<string, unknown> & {
    [key: symbol]: unknown;
  };
  lex[GLOBAL_LEX_VERSION] = 0;
  for (const [name, cell] of entries) lex.set(name, cell);
  const globals: Record<symbol, unknown> = {};
  Object.defineProperty(globals, GLOBAL_LEX_KEY, {
    value: lex,
    enumerable: false,
  });
  return globals;
}

describe("自递归内联", () => {
  it("fib / countdown / fact 生成守卫与克隆体，产物使用 GUARD_SELF_CALLEE", () => {
    const sources: Array<[string, string, unknown[][]]> = [
      [
        "fib",
        "function fib(n) { if (n <= 1) return n; return fib(n - 1) + fib(n - 2); }",
        [[-1], [0], [1], [2], [5], [10]],
      ],
      [
        "countdown",
        "function countdown(n) { if (n <= 0) return 0; return 1 + countdown(n - 1); }",
        [[0], [1], [5], [20]],
      ],
      [
        "fact",
        "function fact(n) { if (n <= 1) return 1; return n * fact(n - 1); }",
        [[0], [1], [5], [10]],
      ],
    ];
    for (const [name, source, argLists] of sources) {
      const { module } = compileIR(source, name);
      expect(guardCount(source, name)).toBeGreaterThan(0);
      expect(collectUsedOpcodes(module).has(OP.GUARD_SELF_CALLEE)).toBe(true);
      expect(disassemble(module)).toContain("GUARD_SELF_CALLEE");
      for (const args of argLists) {
        expectVMMatchesNative(source, name, args);
      }
    }
  });

  it("常量实参特化：被内联体的常量分支直接折叠", () => {
    // f(1) 内联后实参写常量槽，`1 <= 1` 折叠成真，克隆体只剩常量写回。
    const source =
      "function f(n) { if (n <= 1) return n; return f(1) + f(n - 1); }";
    const ops = irOps(source);
    expect(ops).toContain("guard-self-callee");
    expect(ops).toContain("store-const-local");
    for (const n of [0, 1, 2, 3, 5, 10]) {
      expectVMMatchesNative(source, "f", [n]);
    }
  });

  it("非全部常量实参仍按原顺序求值后逆序写槽", () => {
    const cases: [string, unknown[]][] = [
      [
        "function f(a, b, n) { if (n <= 0) return a * 100 + b; return f(a + 1, b * 2, n - 1); }",
        [1, 2, 4],
      ],
      [
        "function f(n, x) { if (n <= 0) return x; return f(n - 1, x + 'a'); }",
        [3, ""],
      ],
      ["function f(n) { if (n <= 0) return 0; return f(n - 1) + 1; }", [3]],
    ];
    for (const [source, args] of cases) {
      // 尾递归可能被消除为循环（无守卫）；非尾调用仍保留守卫。
      const isTailCall = /return\s+\w+\([^)]*\)\s*;/.test(source);
      if (!isTailCall) {
        expect(guardCount(source)).toBeGreaterThan(0);
      }
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("默认参数、let / const、TDZ 与体内循环语义保持", () => {
    const cases: [string, string, unknown[]][] = [
      [
        "dflt",
        "function dflt(n = 3) { if (n <= 0) return 0; return n + dflt(n - 1); }",
        [],
      ],
      [
        "dflt",
        "function dflt(n = 3) { if (n <= 0) return 0; return n + dflt(n - 1); }",
        [4],
      ],
      [
        "dflt",
        "function dflt(n = 3) { if (n <= 0) return 0; return n + dflt(n - 1); }",
        [undefined],
      ],
      [
        "f",
        "function f(n) { if (n <= 0) return 0; let x = n * 2; return x + f(n - 1); }",
        [5],
      ],
      [
        "f",
        "function f(n) { if (n <= 0) return 1; const k = 2; return k * n + f(n - 1); }",
        [4],
      ],
      [
        "f",
        "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; if (n <= 0) return s; return s + f(n - 1); }",
        [6],
      ],
    ];
    for (const [name, source, args] of cases) {
      expect(guardCount(source, name)).toBeGreaterThan(0);
      expectVMMatchesNative(source, name, args);
    }
    // TDZ 错误在克隆体内同样抛出。
    expectVMThrows(
      "function f(n) { if (n <= 0) return 0; const y = x; let x = 1; return f(n - 1) + y; }",
      "f",
      "ReferenceError",
      [3],
    );
  });

  it("全局词法遮蔽时守卫走普通调用路径，TDZ 遮蔽照常抛错", () => {
    const source =
      "function f(n) { if (n <= 0) return 0; return f(n - 1) + 1; }";
    const { module } = compileIR(source);
    const run = (args: unknown[], globalObject?: object) =>
      executeFunction(module, 0, { args, globalObject });

    expect(run([3])).toBe(3);
    // 遮蔽为普通函数：递归调用落到宿主函数上。
    expect(
      run(
        [3],
        globalsWithLexical([["f", { value: () => 100, initialized: true }]]),
      ),
    ).toBe(101);
    // 遮蔽绑定处于 TDZ：解析被调用者时先抛 ReferenceError。
    let caught: unknown;
    try {
      run(
        [3],
        globalsWithLexical([
          ["f", { value: undefined, initialized: false, tdz: true }],
        ]),
      );
    } catch (error) {
      caught = error;
    }
    expect(
      (caught as { constructor?: { name?: string } })?.constructor?.name,
    ).toBe("ReferenceError");
  });

  it("多个调用点最多内联三处，剩余调用保持普通调用", () => {
    const source =
      "function f(n) { if (n <= 0) return 0; return f(n - 1) + f(n - 1) + f(n - 1) + f(n - 1); }";
    expect(guardCount(source)).toBe(3);
    for (const n of [0, 1, 2, 3]) {
      expectVMMatchesNative(source, "f", [n]);
    }
  });

  it("单调用点线性递归沿克隆体继续展开", () => {
    const source =
      "function f(n) { if (n <= 0) return 0; return 1 + f(n - 1); }";
    expect(guardCount(source)).toBe(4);
    for (const n of [0, 1, 5, 40]) {
      expectVMMatchesNative(source, "f", [n]);
    }
  });

  it("不满足内联条件时原样保留：arguments / this / try / 闭包 / async / 超大函数", () => {
    const cases: Array<[string, unknown[][], unknown?]> = [
      [
        "function f(n) { if (n <= 0) return arguments.length; return f(n - 1); }",
        [[0], [3]],
      ],
      [
        "function f(n) { if (n <= 0) return this; return f(n - 1); }",
        [[0], [3]],
        { tag: 1 },
      ],
      [
        "function f(n) { try { if (n <= 0) return 0; return f(n - 1); } finally { } }",
        [[0], [3]],
      ],
      [
        "function f(n) { const g = () => n; if (n <= 0) return g(); return f(n - 1); }",
        [[0], [3]],
      ],
      ["async function f(n) { if (n <= 0) return 0; return f(n - 1); }", []],
      [
        `function f(n) { if (n <= 0) return 0; ${Array.from({ length: 70 }, () => "n = n - 1;").join(" ")} return f(n - 1); }`,
        [[0], [3]],
      ],
    ];
    for (const [source, argLists, thisValue] of cases) {
      expect(guardCount(source)).toBe(0);
      if (source.startsWith("async")) continue;
      for (const args of argLists) {
        expectVMMatchesNative(source, "f", args, thisValue);
      }
    }
  });

  it("多目标合并编译不做自递归内联，语义不变", () => {
    const source = `
      function main(n) { return helper(n); }
      function helper(n) { if (n <= 1) return 1; return n * helper(n - 1); }
    `;
    const ast = new AcornParserAdapter().parse(source, {
      sourceType: "script",
      ecmaVersion: "latest",
    }).ast;
    const functions = collectFunctions(ast);
    const targets = ["main", "helper"].map((name) => {
      const fn = functions.find(
        (candidate) =>
          (candidate.id as { name?: string } | null)?.name === name,
      );
      if (!fn) throw new Error(`找不到函数 ${name}`);
      return fn;
    });
    const { module, targets: units } = compileFunctionNodes(
      targets,
      false,
      false,
      undefined,
      new Set(["main", "helper"]),
    );
    expect(collectUsedOpcodes(module).has(OP.GUARD_SELF_CALLEE)).toBe(false);
    const executor = createExecutor(module);
    expect(executor.call(units[0]!.functionId, [5])).toBe(120);
  });

  it("常量池扰动、序列化与预解码往返后语义不变", () => {
    const source =
      "function f(n) { if (n <= 0) return 0; return f(n - 1) + f(0) + n; }";
    const { module } = compileIR(source);
    const permuted = permuteConstantPool(module, 17);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    expect(collectUsedOpcodes(decoded).has(OP.GUARD_SELF_CALLEE)).toBe(true);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    const args = [4];
    const expected = 10;
    expect(executeFunction(decoded, 0, { args })).toBe(expected);
    expect(executeFunction(predecoded, 0, { args })).toBe(expected);
    expectVMMatchesNative(source, "f", args);
  });

  it("尾递归消除：尾位置自调用转为循环，语义与原生一致", () => {
    const cases: Array<[string, string, unknown[]]> = [
      [
        "function f(n, acc) { if (n <= 1) return acc; return f(n - 1, acc * n); }",
        "f",
        [10, 1],
      ],
      [
        "function gcd(a, b) { if (b === 0) return a; return gcd(b, a % b); }",
        "gcd",
        [48, 18],
      ],
      [
        "function sum(n, acc) { if (n <= 0) return acc; return sum(n - 1, acc + n); }",
        "sum",
        [100, 0],
      ],
    ];
    for (const [source, name, args] of cases) {
      expectVMMatchesNative(source, name, args);
    }
  });
});
