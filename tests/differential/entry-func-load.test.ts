/**
 * 差分：模块入口函数名的读取专化（LOAD_ENTRY_FUNC）。
 *
 * 顶层函数递归自调用走 `LOAD_GLOBAL 入口名`：运行时按
 * 全局词法环境 → nameToFunc → 全局对象的顺序解析，其中 nameToFunc 只在
 * Runtime 构造时登记模块入口函数名（fid 0），因此入口名在无词法遮蔽时恒为
 * 同一个函数句柄。这里验证专化路径与原语义一致，覆盖全局词法遮蔽、TDZ、
 * 宿主全局属性改写、非标准词法环境等边界。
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
// 只读取入口名而不调用：避免跨模块函数句柄（其它脚本创建的闭包）被本模块 CALL。
const SELF_RETURN_SOURCE = `function f() { return f; }`;

describe("差分：入口函数名读取专化", () => {
  it("递归自调用发射 LOAD_ENTRY_FUNC 且保持平坦帧", () => {
    const { module } = compile(FIB_SOURCE, { functionName: "f" });
    const asm = disassemble(module);
    // `f(n - k)` 自递归已融合成 CALL_SELF_LOCAL_SUB_CONST，仍走入口函数专化。
    expect(asm).toContain("CALL_SELF_LOCAL_SUB_CONST");
    expect(asm).not.toContain("LOAD_GLOBAL");
    expect(module.functions[0]!.flags & 1024).not.toBe(0);
    expectMatchesNative(FIB_SOURCE, "f", [10]);
  });

  it("其它全局名仍走通用 LOAD_GLOBAL 且语义一致", () => {
    const src = `function f(n) { if (n <= 0) return 0; return helper(n) + f(n - 1); }`;
    const { module } = compile(src, { functionName: "f" });
    const asm = disassemble(module);
    expect(asm).toContain("CALL_SELF_LOCAL_SUB_CONST");
    expect(asm).toContain("LOAD_GLOBAL");
    const globals = { helper: (x: number): number => x * 2 };
    expect(
      executeFunction(module, 0, { args: [5], globalObject: globals }),
    ).toBe(30);
  });

  it("嵌套闭包里的入口名自引用与原生一致", () => {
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

  it("宿主全局对象上的同名属性不改变入口函数解析（保持原 LOAD_GLOBAL 语义）", () => {
    const { module } = compile(FIB_SOURCE, { functionName: "f" });
    const globals = { f: () => -1 };
    expect(
      executeFunction(module, 0, { args: [7], globalObject: globals }),
    ).toBe(13);
  });

  it("realm 全局词法绑定遮蔽入口名时读取词法值，新增绑定后缓存失效", () => {
    const globals: Record<string, unknown> = {};
    const { module } = compile(SELF_RETURN_SOURCE, { functionName: "f" });
    expect(disassemble(module)).toContain("LOAD_ENTRY_FUNC");
    const rt = createRuntime(serialize(module), { globals });
    const first = rt.call(0, [], globals);
    expect(typeof first).toBe("function");

    // 无关词法绑定：不遮蔽入口名，仍解析为同一个入口函数句柄。
    runGlobal("let unrelated = 1;", globals);
    expect(rt.call(0, [], globals)).toBe(first);

    // 同名 let 绑定遮蔽入口名：函数体内的 f 解析到词法绑定的值。
    runGlobal("let f = 100;", globals);
    expect(rt.call(0, [], globals)).toBe(100);
  });

  it("遮蔽绑定处于 TDZ 时抛 ReferenceError", () => {
    const globals: Record<string, unknown> = {};
    const { module } = compile(SELF_RETURN_SOURCE, { functionName: "f" });
    const rt = createRuntime(serialize(module), { globals });
    expect(typeof rt.call(0, [], globals)).toBe("function");

    globals.__call = () => rt.call(0, [], globals);
    // `let f = __call()` 求值初始化表达式时 f 的绑定已登记但未初始化。
    expect(() => runGlobal("let f = __call();", globals)).toThrow(
      ReferenceError,
    );
  });

  it("非 Byteveil 创建的全局词法环境按 LOAD_GLOBAL 顺序回退", () => {
    const src = `function f(n) { return n <= 0 ? 0 : 1 + f(n - 1); }`;
    const { module } = compile(src, { functionName: "f" });
    const lexKey = Symbol.for("byteveil.realm.globalLex");

    // 隐藏键不是 Map（lookupGlobalLex 视为不存在）→ 回退 nameToFunc 入口句柄。
    const nonMap: Record<symbol, unknown> = { [lexKey]: null };
    expect(
      executeFunction(module, 0, { args: [5], globalObject: nonMap }),
    ).toBe(5);

    // 手工 Map 且没有版本号 → 直接按词法单元取值。
    const seeded: Record<symbol, unknown> = {
      [lexKey]: new Map([
        ["f", { value: (x: number) => x * 10, initialized: true }],
      ]),
    };
    expect(
      executeFunction(module, 0, { args: [5], globalObject: seeded }),
    ).toBe(41);
  });
});
