/**
 * 差分：入口函数自递归调用的专化调用（CALL_SELF）。
 *
 * 函数体内 `入口名(...)` 编译为 `LOAD_ENTRY_FUNC` + `CALL_SELF`：被调用者的
 * 解析与求值顺序保持原样（仍走入口名守卫与词法遮蔽 / TDZ 语义），仅在栈上
 * 被调用者确实等于入口函数句柄时直接建帧；否则走与通用 CALL 一致的慢路径。
 */
import { describe, expect, it } from "vitest";

import {
  AcornParserAdapter,
  compile,
  compileFunctionNode,
  createRuntime,
  disassemble,
  serialize,
} from "@byteveil/core";
import { executeFunction } from "@byteveil/core/advanced";

const parser = new AcornParserAdapter();

/** 把脚本体包成函数，按 globalCode 语义编译（与 global-lexical 测试一致）。 */
function compileGlobal(body: string): string | Uint8Array {
  const { ast } = parser.parse(`function __bv_main(){\n${body}\n}`, {
    sourceType: "script",
    ecmaVersion: "latest",
  });
  const fn = ast.body[0] as never;
  return serialize(compileFunctionNode(fn, 0, false, true).module);
}

/** 在共享全局对象上执行一段全局脚本（会创建 / 写入 realm 词法环境）。 */
function runGlobal(body: string, globals: object): unknown {
  return createRuntime(compileGlobal(body), { globals }).call(0, [], globals);
}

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
): void {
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
}

const FIB_SOURCE = `function f(n) { if (n <= 1) return n; return f(n - 1) + f(n - 2); }`;
const DEEP_SOURCE = `function f(n) { if (n <= 0) return 0; return 1 + f(n - 1); }`;

describe("差分：入口函数自递归调用专化", () => {
  it("递归自调用发射 CALL_SELF 且保持平坦帧，结果与原生一致", () => {
    const { module } = compile(FIB_SOURCE, { functionName: "f" });
    const asm = disassemble(module);
    expect(asm).toContain("CALL_SELF_LOCAL_SUB_CONST");
    // 自递归一层内联后，原调用点与克隆体内的自调用都专化为 CALL_SELF。
    expect(asm.match(/CALL_SELF/g)?.length).toBeGreaterThanOrEqual(2);
    expect(module.functions[0]!.flags & 1024).not.toBe(0);
    for (const [n, expected] of [
      [0, 0],
      [1, 1],
      [2, 1],
      [5, 5],
      [10, 55],
    ] as const) {
      expect(executeFunction(module, 0, { args: [n] })).toBe(expected);
      expectMatchesNative(FIB_SOURCE, "f", [n]);
    }
  });

  it("深层递归单参数自调用与原生一致", () => {
    const { module } = compile(DEEP_SOURCE, { functionName: "f" });
    const asm = disassemble(module);
    expect(asm).toContain("CALL_SELF_LOCAL_SUB_CONST");
    expect(executeFunction(module, 0, { args: [80] })).toBe(80);
    expectMatchesNative(DEEP_SOURCE, "f", [80]);
  });

  it("多实参自调用保留通用 CALL_SELF", () => {
    // 必须写成非尾调用：尾位置的 `return f(...)` 会被尾递归消除改成循环，
    // 不再发射 CALL_SELF，这里要覆盖的是通用多实参自调用路径。
    const source = `function f(n, acc) { if (n <= 0) return acc; return 1 + f(n - 1, acc); }`;
    const { module } = compile(source, { functionName: "f" });
    const asm = disassemble(module);
    expect(asm).toContain("LOAD_ENTRY_FUNC");
    expect(asm).toContain("CALL_SELF 2");
    expect(executeFunction(module, 0, { args: [4, 7] })).toBe(11);
    expectMatchesNative(source, "f", [4, 7]);
  });

  it("被调用者仅作为值使用时不发射 CALL_SELF", () => {
    const source = `function f() { return f; }`;
    const { module } = compile(source, { functionName: "f" });
    const asm = disassemble(module);
    expect(asm).toContain("LOAD_ENTRY_FUNC");
    expect(asm).not.toContain("CALL_SELF");
    const value = executeFunction(module, 0, { args: [] });
    expect(typeof value).toBe("function");
  });

  it("嵌套闭包里的自递归与原生一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `function f(n) { if (n <= 0) return 0; const g = () => f(n - 1); return 1 + g(); }`,
        [5],
      ],
      [
        `function f(n) { if (n <= 1) return n; const go = function() { return f(n - 1) + f(n - 2); }; return go(); }`,
        [8],
      ],
    ];
    for (const [src, args] of cases) {
      const { module } = compile(src, { functionName: "f" });
      expect(disassemble(module)).toContain("LOAD_ENTRY_FUNC");
      expectMatchesNative(src, "f", args);
    }
  });

  it("宿主全局对象上的同名属性不改变入口函数解析", () => {
    const { module } = compile(FIB_SOURCE, { functionName: "f" });
    const globals = { f: () => -1 };
    expect(
      executeFunction(module, 0, { args: [7], globalObject: globals }),
    ).toBe(13);
  });

  it("realm 全局词法绑定遮蔽入口名时慢路径按词法值调用", () => {
    const globals: Record<string, unknown> = {};
    const { module } = compile(FIB_SOURCE, { functionName: "f" });
    expect(disassemble(module)).toContain("CALL_SELF");
    const rt = createRuntime(serialize(module), { globals });
    expect(rt.call(0, [10], globals)).toBe(55);

    // 遮蔽为宿主函数（非句柄）→ CALL_SELF 慢路径走 callHost。
    globals.__host = (n: number): number => n * 10;
    runGlobal("let f = __host;", globals);
    expect(rt.call(0, [3], globals)).toBe(30);

    // 遮蔽为非函数值 → 调用时抛 TypeError，与原生一致。
    const globals2: Record<string, unknown> = {};
    const rt2 = createRuntime(serialize(module), { globals: globals2 });
    runGlobal("let f = 5;", globals2);
    expect(outcome(() => rt2.call(0, [3], globals2))).toEqual({
      error: "TypeError",
    });
  });

  it("遮蔽绑定处于 TDZ 时调用处抛 ReferenceError", () => {
    const globals: Record<string, unknown> = {};
    const { module } = compile(FIB_SOURCE, { functionName: "f" });
    const rt = createRuntime(serialize(module), { globals });
    globals.__call = () => rt.call(0, [3], globals);
    expect(() => runGlobal("let f = __call();", globals)).toThrow(
      ReferenceError,
    );
  });
});
