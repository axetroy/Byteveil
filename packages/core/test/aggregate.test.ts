import { describe, expect, it } from "vitest";

import {
  AcornParserAdapter,
  collectFunctions,
  compile,
  compileFunctionNodes,
  createRuntime,
  obfuscate,
} from "@byteveil/core";
import { createExecutor } from "@byteveil/core/advanced";

/** 在函数作用域里执行产物，createRuntime 由参数注入（与打包器产物一致）。 */
function load<T>(code: string, returnExpr: string): T {
  const factory = new Function(
    "createRuntime",
    `${code}\nreturn (${returnExpr});`,
  );
  return factory(createRuntime) as T;
}

function parse(source: string) {
  return new AcornParserAdapter().parse(source, {
    sourceType: "script",
    ecmaVersion: "latest",
  }).ast;
}

function functionsOf(source: string) {
  return collectFunctions(parse(source));
}

/** 编译一组目标并逐个调用，返回每个目标的结果。 */
function runAggregated(
  source: string,
  names: readonly string[],
  argsPerName: readonly unknown[][] = [],
): unknown[] {
  const functions = functionsOf(source);
  const targets = names.map((name) => {
    const fn = functions.find((candidate) => {
      const id = candidate.id as { name?: string } | null;
      return id?.name === name;
    });
    if (!fn) throw new Error(`找不到函数 ${name}`);
    return fn;
  });

  const { module, targets: units } = compileFunctionNodes(targets);
  const executor = createExecutor(module);
  return units.map((unit, index) =>
    executor.call(unit.functionId, argsPerName[index] ?? []),
  );
}

describe("多目标聚合编译", () => {
  it("两个目标的同名绑定互不干扰", () => {
    const source = `
      function a(n) { let x = 1; return x * n; }
      function b(n) { let x = 100; return x + n; }
    `;
    expect(runAggregated(source, ["a", "b"], [[3], [3]])).toEqual([3, 103]);
  });

  it("闭包捕获的绑定各自解析到自己的帧", () => {
    const source = `
      function a() { const base = 10; return (() => base + 1)(); }
      function b() { const base = 20; return (() => base + 2)(); }
    `;
    expect(runAggregated(source, ["a", "b"])).toEqual([11, 22]);
  });

  it("融合指令引用的绑定随目标重定位", () => {
    const source = `
      function a(o) { let x; x = o.a; let y; y = 5; return x + y; }
      function b(o) { let x; x = o.a; let y; y = 7; return x + y; }
    `;
    expect(runAggregated(source, ["a", "b"], [[{ a: 1 }], [{ a: 2 }]])).toEqual(
      [6, 9],
    );
  });

  it("私有名编号在不同目标间不串号", () => {
    const source = `
      function a() {
        class Box { #v = 7; get() { return this.#v; } }
        return new Box().get();
      }
      function b() {
        class Box { #v = 9; get() { return this.#v; } }
        return new Box().get();
      }
    `;
    expect(runAggregated(source, ["a", "b"])).toEqual([7, 9]);
  });

  it("模板站点与生成器状态各自独立", () => {
    const source = `
      function a(tag) { return tag\`A\${1}\`; }
      function b(tag) { return tag\`B\${2}\`; }
    `;
    const tag = (strings: TemplateStringsArray): string => strings.join("|");
    expect(runAggregated(source, ["a", "b"], [[tag], [tag]])).toEqual([
      "A|",
      "B|",
    ]);
  });

  it("直连模块函数名标记使跨目标调用与自递归直接解析为模块句柄", () => {
    const source = `
      function main(n) { return helper(n); }
      function helper(n) { if (n <= 1) return 1; return n * helper(n - 1); }
    `;
    const functions = functionsOf(source);
    const targets = [
      functions.find(
        (fn) => (fn.id as { name?: string } | null)?.name === "main",
      )!,
      functions.find(
        (fn) => (fn.id as { name?: string } | null)?.name === "helper",
      )!,
    ];
    const { module, targets: units } = compileFunctionNodes(
      targets,
      false,
      false,
      undefined,
      new Set(["main", "helper"]),
    );
    expect(module.functions[units[0]!.functionId]!.flags & 4096).not.toBe(0);
    expect(module.functions[units[1]!.functionId]!.flags & 4096).not.toBe(0);
    const executor = createExecutor(module);
    expect(executor.call(units[0]!.functionId, [5])).toBe(120);

    const plain = compileFunctionNodes(targets);
    expect(
      plain.module.functions[plain.targets[0]!.functionId]!.flags & 4096,
    ).toBe(0);
  });
});

describe("跨基本块局部聚合标量替换", () => {
  it("对象字面量属性在支配块内跨块读取时折叠", () => {
    const source = `
      function f(cond) {
        const o = { a: 1, b: 2 };
        if (cond) return o.a;
        return o.b;
      }
    `;
    const { ir } = compile(source, { functionName: "f" });
    const ops = ir.blocks.flatMap((b) => b.instructions.map((i) => i.op));
    expect(ops).not.toContain("make-object");
    expect(ops).not.toContain("get-property");
    const { code } = obfuscate(source, { functionName: "f" });
    const f = load<(cond: boolean) => number>(code, "f");
    expect([f(true), f(false)]).toEqual([1, 2]);
  });

  it("数组字面量下标与 length 在循环体读取时折叠", () => {
    const source = `
      function f(n) {
        const arr = [10, 20, 30];
        let s = 0;
        for (let i = 0; i < n; i++) s += arr.length + arr[2];
        return s;
      }
    `;
    const { ir } = compile(source, { functionName: "f" });
    const ops = ir.blocks.flatMap((b) => b.instructions.map((i) => i.op));
    expect(ops).not.toContain("make-array");
    const { code } = obfuscate(source, { functionName: "f" });
    const f = load<(n: number) => number>(code, "f");
    expect(f(4)).toBe(4 * (3 + 30));
  });

  it("声明前跨块读取仍保留 TDZ 抛错", () => {
    const source = `
      function g(cond) {
        if (cond) return o.a;
        const o = { a: 1 };
        return o.a;
      }
    `;
    const { code } = obfuscate(source, { functionName: "g" });
    const g = load<(cond: boolean) => number>(code, "g");
    expect(() => g(true)).toThrow(ReferenceError);
    expect(g(false)).toBe(1);
  });

  it("属性被写入时不做聚合折叠", () => {
    const source = `
      function f(cond) {
        const o = { a: 1 };
        if (cond) o.a = 5;
        return o.a;
      }
    `;
    const { code } = obfuscate(source, { functionName: "f" });
    const f = load<(cond: boolean) => number>(code, "f");
    expect([f(true), f(false)]).toEqual([5, 1]);
  });
});

describe("obfuscate 的产物聚合", () => {
  const source = `/** @virtualize */
function one(x) { return x + 1; }

/** @virtualize */
function two(x) { return x * 2; }

/** @virtualize */
function three(x) { return x - 3; }`;

  it("aggregate: module 只生成一份运行时实例", () => {
    const result = obfuscate(source, {
      selection: "annotated",
      aggregate: "module",
    });
    expect(result.code.match(/createRuntime\(/g)).toHaveLength(1);
  });

  it("默认为逐个函数各一份运行时实例", () => {
    const result = obfuscate(source, { selection: "annotated" });
    expect(result.code.match(/createRuntime\(/g)).toHaveLength(3);
  });

  it("聚合不改变包装器与函数体的对应关系", () => {
    const single = obfuscate(source, { selection: "annotated" });
    const aggregate = obfuscate(source, {
      selection: "annotated",
      aggregate: "module",
    });
    // 三个包装器都在，且各自调用不同函数号。
    const ids = [...aggregate.code.matchAll(/__byteveil\.call\((\d+)/g)].map(
      (match) => match[1],
    );
    expect(ids).toEqual(["0", "1", "2"]);
    expect(single.code.match(/function one\(/g)).toHaveLength(1);
    expect(aggregate.code.match(/function one\(/g)).toHaveLength(1);
  });

  it("聚合模式下跨函数引用与自递归结果与原生一致", () => {
    const source = `
      function main(n) { return helper(n) + 1; }
      function helper(n) { if (n <= 1) return 1; return n * helper(n - 1); }
    `;
    const result = obfuscate(source, { aggregate: "module" });
    const api = load<{ main: (n: number) => number }>(result.code, "{ main }");
    expect(api.main(5)).toBe(121);
  });

  it("函数名被写入时不做直连优化，语义保持与原生一致", () => {
    const source = `
      function main(x) { helper = (v) => v * 10; return helper(x); }
      function helper(x) { return x + 1; }
    `;
    const result = obfuscate(source, { aggregate: "module" });
    const api = load<{ main: (n: number) => number }>(result.code, "{ main }");
    expect(api.main(3)).toBe(30);
  });

  it("嵌套目标在聚合模式下仍报 BYV104", () => {
    const nested = `/** @virtualize */
function outer(x) {
  /** @virtualize */
  function inner(y) { return y + 1; }
  return inner(x) + 1;
}
/** @virtualize */
function other(x) { return x * 3; }`;
    const result = obfuscate(nested, {
      selection: "annotated",
      aggregate: "module",
    });
    expect(result.diagnostics.some((d) => d.code === "BYV104")).toBe(true);
    // outer 与 other 两个根目标合成一份实例。
    expect(result.code.match(/createRuntime\(/g)).toHaveLength(1);
  });
});
