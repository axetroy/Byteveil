import { describe, expect, it } from "vitest";

import { createRuntime, obfuscate, rewriteModuleBody } from "@byteveil/core";

/**
 * 产物是 ESM，带 import/export；测试里剥掉这些声明，改成在同一函数作用域内
 * 执行，以便直接读回被桥接的绑定。剥掉后绑定本身不变，只是不走模块链接器。
 */
function load(code: string, returnExpr: string): unknown {
  // 混淆重命名会把本地名换成不透明名，导出子句形如 `export { _$x as count }`；
  // 用临时全局 getter 还原对外名字，保持对宿主绑定的实时读取。
  const aliases: { local: string; exported: string }[] = [];
  const script = code
    .replace(/^export\s*\{([^}]*)\}[^;]*;?\s*$/gm, (_line, body: string) => {
      for (const part of body.split(",")) {
        const match =
          /^\s*([$A-Za-z_][$\w]*)\s+as\s+([$A-Za-z_][$\w]*)\s*$/.exec(part);
        if (match) aliases.push({ local: match[1]!, exported: match[2]! });
      }
      return "";
    })
    .replace(/^export\s+default\s+/gm, "")
    .replace(/^export\s+/gm, "");
  const aliasPrelude = aliases
    .map(
      ({ local, exported }) =>
        `Object.defineProperty(globalThis, ${JSON.stringify(exported)}, { get: function () { return ${local}; }, configurable: true });`,
    )
    .join("\n");
  const factory = new Function(
    "createRuntime",
    `${script}\n${aliasPrelude}\nreturn (${returnExpr});`,
  );
  try {
    return factory(createRuntime);
  } finally {
    for (const { exported } of aliases) {
      delete (globalThis as Record<string, unknown>)[exported];
    }
  }
}

/** 按严格模式执行去掉 import/export 的原生模块，用于与虚拟化产物对比。 */
function loadNative(source: string, returnExpr: string): unknown {
  const script = source
    .replace(/^export\s*\{[^}]*\}[^;]*;?\s*$/gm, "")
    .replace(/^export\s+default\s+/gm, "")
    .replace(/^export\s+/gm, "");
  const factory = new Function(
    `"use strict";\n${script}\nreturn (${returnExpr});`,
  );
  return factory();
}

describe("模块体虚拟化", () => {
  it("保留 import/export，把其余语句搬进虚拟函数", () => {
    const src = `import { helper } from "./h.js";
export const VALUE = 5;
const base = 2;
export const total = base + VALUE;
export function native() { return 9; }
`;
    const rewritten = rewriteModuleBody(src);

    expect(rewritten.code).toMatchSnapshot();
    expect(rewritten.functionName).toBe("__bv_module");
    expect([...rewritten.exportedNames].sort()).toEqual([
      "VALUE",
      "native",
      "total",
    ]);
  });

  it("完整模块语法改写快照", () => {
    const src = `import def, { helper as h } from "./h.js";
import * as ns from "./ns.js";
export const { a, b: c } = source;
export let x = 1, y = x + 1;
const local = (v) => v + a;
function add(p, q) { return local(p) + q + h + ns.k + def; }
export { local as alias, add, local as renamed };
export { external } from "./m.js";
export * from "./all.js";
export default { a, c, x, y, add };
`;
    const rewritten = rewriteModuleBody(src);

    expect(rewritten.code).toMatchSnapshot();
    expect(rewritten.functionName).toBe("__bv_module");
  });

  it("re-export 不把外部名当成本地导出", () => {
    const src = `export { foo, bar as baz } from "./m.js";
const keep = 1;
export { keep };
`;
    const rewritten = rewriteModuleBody(src);

    expect(rewritten.code).toMatchSnapshot();
    expect([...rewritten.exportedNames].sort()).toEqual(["keep"]);
  });

  it("顶层函数声明提升后可通过 export 子句导出", () => {
    const src = `function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }
const label = "fact";
export { fact, label };
`;
    const rewritten = rewriteModuleBody(src);

    expect(rewritten.code).toMatchSnapshot();
    const { code } = obfuscate(src, { moduleBody: true });
    expect(load(code, "fact(5)")).toBe(120);
    expect(load(code, "label")).toBe("fact");
  });

  it("导出函数可访问未导出的模块绑定", () => {
    const src = `const factor = 3;
function calc(n) { return n * factor; }
export function run(n) { return calc(n); }
`;
    const rewritten = rewriteModuleBody(src);

    expect(rewritten.code).toMatchSnapshot();
    const { code } = obfuscate(src, { moduleBody: true });
    expect(load(code, "run(4)")).toBe(12);
  });

  it("导出声明里的解构模式", () => {
    const src = `const source = { p: 4, q: 5 };
export const { p, q: renamed } = source;
`;
    const rewritten = rewriteModuleBody(src);

    expect(rewritten.code).toMatchSnapshot();
    const { code } = obfuscate(src, { moduleBody: true });
    expect(load(code, "p + renamed")).toBe(9);
  });

  it("最终产物快照", () => {
    const src = `export const VALUE = 5;
export const total = VALUE + 1;
`;
    const { code, diagnostics } = obfuscate(src, { moduleBody: true });

    expect(code).toMatchSnapshot();
    expect(diagnostics.map((d) => d.code)).toEqual(["BYV100", "BYV106"]);
  });

  it("导出的可变绑定在多次调用间保持共享", () => {
    const src = `export let counter = 0;
export function bump() { counter += 1; return counter; }
`;
    const { code } = obfuscate(src, { moduleBody: true });
    const api = load(code, "{ bump, read: () => counter }") as {
      bump: () => number;
      read: () => number;
    };

    expect(api.bump()).toBe(1);
    expect(api.bump()).toBe(2);
    expect(api.read()).toBe(2);
  });

  it("导出绑定由 VM 写入后宿主可读", () => {
    const src = `export const VALUE = 5;
const base = 2;
export const total = base + VALUE;
`;
    const { code, diagnostics } = obfuscate(src, { moduleBody: true });

    expect(diagnostics.some((d) => d.code === "BYV106")).toBe(true);
    expect(load(code, "total")).toBe(7);
  });

  it("无 import 的模块体也能整体虚拟化", () => {
    const src = `export const a = 3;
export let b = 4;
console.log(a + b);`;
    const rewritten = rewriteModuleBody(src);
    const { code } = obfuscate(src, { moduleBody: true });

    expect(rewritten.code).toMatchSnapshot();
    expect(load(code, "a + b")).toBe(7);
  });

  it("顶层块与循环里的 var 提升为模块绑定并通过桥接写回", () => {
    const src = `let sum = 0;
for (var i = 0; i < 3; i += 1) { sum += i; }
if (sum > 0) { var tag = "ok"; }
export { sum, i, tag };
function get() { return get; }
export { get };
`;
    const rewritten = rewriteModuleBody(src);

    expect(rewritten.code).toMatchSnapshot();
    const { code } = obfuscate(src, { moduleBody: true });
    expect(load(code, "{ sum, i, tag }")).toEqual({
      sum: 3,
      i: 3,
      tag: "ok",
    });
    // 函数声明改成匿名函数表达式后，内部引用仍指向模块上可变的同名绑定。
    expect(
      load(
        code,
        "(() => { const orig = get; get = 1; return orig() === 1; })()",
      ),
    ).toBe(true);
  });

  it("非导出类声明可被导出函数访问", () => {
    const src = `class C { value() { return 42; } }
export function run() { return new C().value(); }
`;
    const rewritten = rewriteModuleBody(src);

    expect(rewritten.code).toMatchSnapshot();
    const { code } = obfuscate(src, { moduleBody: true });
    expect(load(code, "run()")).toBe(42);
  });

  it("非导出顶层声明留在虚拟函数内部，不生成宿主桥接", () => {
    const src = `const secret = 2;
function calc(x) { return x * secret; }
class Box { static value() { return secret + 1; } }
export function run(x) { return calc(x) + Box.value(); }
`;
    const rewritten = rewriteModuleBody(src);

    expect(rewritten.code).toContain("const secret = 2;");
    expect(rewritten.code).not.toContain("var secret");
    expect(rewritten.code).not.toContain('case "secret"');
    expect(rewritten.code).not.toContain('"calc"');
    expect(rewritten.code).not.toContain('"Box"');

    const { code } = obfuscate(src, { moduleBody: true, format: "module" });
    expect(code).not.toContain('"secret"');
    expect(code).not.toContain("var secret");
    expect(load(code, "run(3)")).toBe(9);
  });

  it("开启混淆时隐藏模块体宿主桥接的键名与回调标识符", () => {
    const src = `import { STORAGE_CRYPTO_SCOPE } from "./crypto.js";
export { STORAGE_CRYPTO_SCOPE };
export function read() { return STORAGE_CRYPTO_SCOPE; }
`;
    const { code } = obfuscate(src, {
      moduleBody: true,
      obfuscation: { constantPoolShuffle: false },
    });
    const bridgeLines = code
      .split("\n")
      .filter((line) => line.includes("__bv_bridge(__bv_globals"));
    expect(bridgeLines.length).toBeGreaterThan(0);
    const bridgeText = bridgeLines.join("\n");
    expect(bridgeText).not.toContain("STORAGE_CRYPTO_SCOPE");
    expect(code).not.toContain("function () { return STORAGE_CRYPTO_SCOPE; }");
  });

  it("开启混淆时模块体私有本地名不出现，导出别名保持可用", () => {
    const src = `const secretLocal = 2;
export { secretLocal as publicName };
export function read() { return secretLocal; }
`;
    const { code } = obfuscate(src, {
      moduleBody: true,
      obfuscation: { constantPoolShuffle: false },
    });

    expect(code).not.toContain("secretLocal");
    expect(code).toContain("publicName");
    expect(load(code, "publicName + read()")).toBe(4);
  });

  it("开启混淆时模块体读写、const 写入与导出桥接仍正确", () => {
    const src = `export let count = 1;
export const VALUE = 5;
export function inc() { count += 1; return count + VALUE; }
export function writeConst(v) {
  try { VALUE = v; return "ok"; } catch (error) { return error.name; }
}
`;
    const { code } = obfuscate(src, {
      moduleBody: true,
      obfuscation: { constantPoolShuffle: false },
    });
    const api = load(code, "{ inc: inc(), count, writeConst: writeConst(9) }");
    expect(api).toEqual({ inc: 7, count: 2, writeConst: "TypeError" });
  });

  it("虚拟函数名避开源码已有标识符", () => {
    const src = `function __bv_module() { return 1; }
const x = __bv_module();`;
    const rewritten = rewriteModuleBody(src);

    expect(rewritten.functionName).toBe("__bv_module1");
    expect(rewritten.code).toContain("function __bv_module1()");
    expect(rewritten.code).toMatchSnapshot();
  });

  it("顶层 await / yield / arguments 在构建期被拒绝", () => {
    expect(() =>
      obfuscate("await Promise.resolve(1);", { moduleBody: true }),
    ).toThrow(/顶层 await/);
    expect(() =>
      obfuscate("const x = arguments;", { moduleBody: true }),
    ).toThrow(/arguments/);
    expect(() =>
      obfuscate("const f = () => arguments;", { moduleBody: true }),
    ).toThrow(/arguments/);
    expect(() =>
      obfuscate("function* g() { yield 1; }\nexport const x = g();", {
        moduleBody: true,
      }),
    ).not.toThrow();
  });

  it("属性名 arguments 不会被误判为顶层引用", () => {
    const src = `const obj = { arguments: 1, f() { return this.arguments; } };
const value = obj.arguments;
export { obj, value };
`;
    expect(() => rewriteModuleBody(src)).not.toThrow();
  });

  it("写入顶层 const 在运行时抛 TypeError", () => {
    // 原生模块也是运行期才抛错：未走到的写入分支不该让构建失败。
    const cases = [
      [
        `export const VALUE = 5;
export const result = (() => { try { VALUE = 6; return "ok"; } catch (e) { return e.name; } })();
`,
        "result",
      ],
      [
        `export const VALUE = 5;
export function set(v) { try { VALUE = v; return "ok"; } catch (e) { return e.name; } }
`,
        "set(6)",
      ],
      [
        `export const VALUE = 5;
function f() { try { VALUE++; return "ok"; } catch (e) { return e.name; } }
export { f };
`,
        "f()",
      ],
    ] as const;
    for (const [src, expr] of cases) {
      const native = loadNative(src, expr);
      expect(native).toBe("TypeError");
      const { code } = obfuscate(src, { moduleBody: true });
      expect(load(code, expr)).toEqual(native);
    }
    expect(() =>
      obfuscate(
        `export const VALUE = 5;\nfunction unused() { VALUE = 6; }\nexport const ok = 1;`,
        { moduleBody: true },
      ),
    ).not.toThrow();
  });

  it("const 的运行时写入错误与原生一致", () => {
    const src = `export function setValue() {
  try { value = 2; return "ok"; } catch (error) { return error.name; }
}
const before = setValue();
const value = 1;
const after = setValue();
export { before, after, value };
`;
    expect(loadNative(src, "{ before, after, value }")).toEqual({
      before: "ReferenceError",
      after: "TypeError",
      value: 1,
    });
    const { code } = obfuscate(src, { moduleBody: true });
    expect(load(code, "{ before, after, value }")).toEqual({
      before: "ReferenceError",
      after: "TypeError",
      value: 1,
    });
  });

  it("顶层解构声明内部 TDZ 抛 ReferenceError", () => {
    const src = `const { a = b, b = 1 } = {};\nexport { a, b };\n`;
    expect(() => loadNative(src, "a")).toThrow(ReferenceError);
    const { code } = obfuscate(src, { moduleBody: true });
    expect(() => load(code, "a")).toThrow(ReferenceError);
  });

  it("默认导出表达式的匿名函数保留推断名 default", () => {
    const src = `export default () => {};\n`;
    const rewritten = rewriteModuleBody(src);
    expect(rewritten.code).toMatchSnapshot();
    const { code } = obfuscate(src, { moduleBody: true });
    expect(load(code, "__bv_default.name")).toBe("default");
  });

  it("被遮蔽的同名绑定写入不受 const 检查影响", () => {
    const src = `const VALUE = 5;
function shadow(VALUE) { VALUE = 2; return VALUE; }
export { VALUE, shadow };
`;
    const { code } = obfuscate(src, { moduleBody: true });

    expect(load(code, "shadow(9) + VALUE")).toBe(7);
  });

  it("带位置副作用的导出与模块体语句保持顺序", () => {
    for (const src of [
      `export const a = 1;\nexport default (console.log("defaults"), 2);\nconst b = 3;`,
      `const a = 1;\nexport class C {}\nconst b = 2;`,
      `export const a = 1;\nexport default class C { static x = 2; }\nconst b = 3;`,
    ]) {
      expect(() => rewriteModuleBody(src)).not.toThrow();
    }
  });

  it("类声明位于模块体之前、中间或之后的顺序正确", () => {
    const before = `export class C { static x = 1; }\nconst y = C.x + 1;\nexport { y };\n`;
    const beforeRewritten = rewriteModuleBody(before);
    expect(beforeRewritten.code).toMatchSnapshot();
    const beforeResult = obfuscate(before, { moduleBody: true });
    expect(load(beforeResult.code, "y")).toBe(2);

    const middle = `const y = 1;\nexport class C {}\nconst z = y + 1;\nexport { z };\n`;
    const middleRewritten = rewriteModuleBody(middle);
    expect(middleRewritten.code).toMatchSnapshot();
    const middleResult = obfuscate(middle, { moduleBody: true });
    expect(load(middleResult.code, "z")).toBe(2);

    const afterOnly = `const y = 1;\nexport const z = y + 1;\nexport class C {}\n`;
    const afterRewritten = rewriteModuleBody(afterOnly);
    expect(afterRewritten.code).toMatchSnapshot();
  });

  it("生成代码先完成虚拟化初始化再输出导出子句", () => {
    const { code } = rewriteModuleBody(
      `export const value = 1;\nexport function run() { return value; }\n`,
    );
    const initIndex = code.indexOf('__bv_init("value", 1)');
    const callIndex = code.indexOf("__bv_module();");
    const exportIndex = code.indexOf("export {");
    expect(initIndex).toBeGreaterThan(-1);
    expect(callIndex).toBeGreaterThan(initIndex);
    expect(exportIndex).toBeGreaterThan(callIndex);
  });

  it("模块体与桥接注入的声明统一使用 var", () => {
    const src = `export let value = 1;\nexport const { a, b } = { a: 1, b: 2 };\nexport function set(v) { value = v; }\n`;
    const { code: rewritten } = rewriteModuleBody(src);

    expect(rewritten).toContain("var __bv_tdz = {};");
    expect(rewritten).toContain(
      "var value = __bv_tdz, a = __bv_tdz, b = __bv_tdz, set;",
    );
    expect(rewritten).toContain("var __bv_pattern_target = {};");
    expect(rewritten).not.toMatch(/(?:^|\n)\s*(?:let|const)\s/);

    const { code } = obfuscate(src, { moduleBody: true, format: "module" });
    expect(code).toContain("function __bv_bridge(g, key, read, write)");
    expect(code).toContain("get: function () { var v;");
    expect(code).toContain("set: function (v) { var cur;");
    expect(code).not.toMatch(/\b(?:let|const) __bv_/);
  });

  it("初始化分发使用 switch，解构 setter 复用辅助函数", () => {
    const { code } = rewriteModuleBody(
      `export let value = 1;\nexport const { a, b } = { a: 2, b: 3 };\n`,
    );

    expect(code).toContain("switch (__bv_name)");
    expect(code).toContain('    case "value": value = __bv_value; return;');
    expect(code).toContain("function __bv_pattern(target, key)");
    expect(code).toContain('__bv_pattern(__bv_pattern_target, "a")');
    expect(code).toContain('__bv_pattern(__bv_pattern_target, "b")');
    expect(code).not.toContain("Object.defineProperty(__bv_pattern_target");
  });

  it("重导出命名空间与导出别名保留在宿主模块", () => {
    const src = `export * as ns from "./ns.js";
export { default } from "./m.js";
let local = 1;
export { local as alias };
`;
    const rewritten = rewriteModuleBody(src);

    expect(rewritten.code).toMatchSnapshot();
    expect([...rewritten.exportedNames]).toEqual(["local"]);
  });

  describe("改写产物与原生执行一致", () => {
    /** 同时快照改写结果，并比较原生模块与虚拟化模块的返回值。 */
    const expectSameAsNative = (source: string, returnExpr: string): void => {
      const rewritten = rewriteModuleBody(source);
      expect(rewritten.code).toMatchSnapshot();

      const native = loadNative(source, returnExpr);
      const { code } = obfuscate(source, { moduleBody: true });
      expect(load(code, returnExpr)).toEqual(native);
    };

    it("顶层 let / const 声明前读取与提前赋值保持 TDZ 一致", () => {
      const src = `const readResult = (() => {
  try { return x; } catch (error) { return error.name; }
})();
const writeResult = (() => {
  try { x = 2; return "ok"; } catch (error) { return error.name; }
})();
const x = 1;
export { readResult, writeResult, x };
`;
      expectSameAsNative(src, "{ readResult, writeResult, x }");
    });

    it("导出函数访问声明前的绑定保持 TDZ 一致", () => {
      const src = `export function readValue() {
  try { return value; } catch (error) { return error.name; }
}
export function writeValue() {
  try { value = 2; return "ok"; } catch (error) { return error.name; }
}
const beforeRead = readValue();
const beforeWrite = writeValue();
const value = 1;
const afterRead = readValue();
const afterWrite = writeValue();
export { beforeRead, beforeWrite, afterRead, afterWrite, value };
`;
      expectSameAsNative(
        src,
        "{ beforeRead, beforeWrite, afterRead, afterWrite, value }",
      );
    });

    it("初始化器中的闭包捕获宿主活绑定", () => {
      const src = `let readSelf = () => readSelf;
readSelf = 2;
const constRead = readSelf;
let { get = () => item, item = 1 } = {};
item = 3;
export { readSelf, constRead, get, item };
`;
      expectSameAsNative(src, "{ readSelf, constRead, get: get(), item }");
    });

    it("默认导出的函数提升与类顺序与原生一致", () => {
      const functionSrc = `const early = fn();
export default function fn() { return 7; }
export { early };
`;
      expectSameAsNative(functionSrc, "early");

      const classSrc = `export default class C { static x = 1; }
const y = C.x + 1;
export { y };
`;
      expectSameAsNative(classSrc, "y");
    });

    it("顶层解构声明前后的访问保持 TDZ 一致", () => {
      const src = `export function readA() {
  try { return a; } catch (error) { return error.name; }
}
const before = readA();
const { a, b = a + 1 } = { a: 2 };
const after = readA();
export { before, after, a, b };
`;
      expectSameAsNative(src, "{ before, after, a, b }");
    });

    it("默认导出的求值时机与顺序一致", () => {
      const src = `const log = [];
const value = (log.push("body"), 5);
export default (log.push("default"), value + 1);
export { log, value };
`;
      expectSameAsNative(src, "{ log, value }");
    });

    it("顶层声明初始化为序列表达式时优先级一致", () => {
      const src = `let a = (1, 2);
const b = (a++, 3);
export { a, b };
`;
      expectSameAsNative(src, "{ a, b }");
    });

    it("多声明符与导出别名的求值顺序一致", () => {
      const src = `const log = [];
function push(value) { log.push(value); return value; }
const a = push(1), b = push(a + 1);
export { a as first, b, log };
`;
      expectSameAsNative(src, "{ first: a, b, log }");
    });

    it("对象与数组解构的默认值、嵌套和 rest 一致", () => {
      const src = `const input = { a: 2, nested: { b: 3 }, list: [4, 5] };
const { a, nested: { b: renamed }, missing = a + 1, ...rest } = input;
const [first, , third = 7, ...tail] = [...input.list, 6];
export { a, renamed, missing, rest, first, third, tail };
`;
      expectSameAsNative(
        src,
        "{ a, renamed, missing, rest, first, third, tail }",
      );
    });

    it("块、循环、for-in 与 for-of 中的 var 一致", () => {
      const src = `const keys = [];
var total = 0;
for (var i = 0; i < 4; i += 1) { total += i; }
if (total > 0) { var status = "ok"; }
for (var key in { x: 1, y: 2 }) { keys.push(key); }
const out = [];
for (var { k, v } of [{ k: "a", v: 1 }, { k: "b", v: 2 }]) {
  out.push(k + v);
}
export { total, i, status, keys, key, out };
`;
      expectSameAsNative(src, "{ total, i, status, keys, key, out }");
    });

    it("函数声明提升与互相递归一致", () => {
      const src = `const early = isEven(4);
function isEven(n) { return n === 0 ? true : isOdd(n - 1); }
function isOdd(n) { return n === 0 ? false : isEven(n - 1); }
const result = [early, isEven(6), isOdd(7), isOdd(8)];
export { isEven, isOdd, result };
`;
      expectSameAsNative(src, "{ result, even: isEven(3), odd: isOdd(3) }");
    });

    it("非导出类与模块状态可被原生导出函数共享", () => {
      const src = `let count = 0;
class Counter {
  constructor(start) { this.value = start; }
  inc() { count += 1; this.value += 1; return this.value; }
}
const counter = new Counter(10);
export function bump() { return counter.inc(); }
export function current() { return { count, value: counter.value }; }
`;
      expectSameAsNative(
        src,
        "(() => { const first = bump(); const second = bump(); return { first, second, ...current() }; })()",
      );
    });

    it("导出函数保留原生 name", () => {
      // 导出绑定以隐式全局赋值的形式交给 VM，漏掉 NamedEvaluation 会让 name 变成空串。
      const src = `export function named(a) { return a; }
export default function defaultNamed() { return 1; }
`;
      expectSameAsNative(src, "[named.name, defaultNamed.name]");
    });

    it("类静态块与 switch 中的同名 const 遮蔽一致", () => {
      // 非导出声明留在 VM 内部；断言要读它们就得先导出，否则宿主侧看不到。
      const src = `export const VALUE = 5;
class Holder {
  static {
    let VALUE = 1;
    VALUE = 2;
    this.note = VALUE;
  }
}
function pick(n) {
  switch (n) {
    case 1:
      let VALUE = 3;
      VALUE = 4;
      return VALUE;
    default:
      return -1;
  }
}
export { Holder, pick };
`;
      expectSameAsNative(
        src,
        "{ value: VALUE, note: Holder.note, picked: pick(1), fallback: pick(2) }",
      );
    });

    it("闭包读写顶层 let 与多次调用一致", () => {
      const src = `let state = 1;
const make = (delta) => () => { state += delta; return state; };
const inc = make(2);
const first = inc();
const second = inc();
export { state, first, second };
`;
      expectSameAsNative(src, "{ state, first, second }");
    });

    it("箭头递归与函数表达式行为一致", () => {
      const src = `const factorial = (n) => n <= 1 ? 1 : n * factorial(n - 1);
const square = function (n) { return n * n; };
const results = [factorial(5), square(6)];
export { results };
`;
      expectSameAsNative(src, "results");
    });

    it("被桥接绑定名为 __bv_value 时同样一致", () => {
      const src = `let __bv_value = 1;
export const read = () => __bv_value;
const update = (value) => { __bv_value = value; return __bv_value; };
const next = update(5);
export { __bv_value, next };
`;
      expectSameAsNative(src, "{ __bv_value, next, read: read() }");
    });

    it("try/catch、throw 与 switch 中的 var 一致", () => {
      const src = `var steps = [];
try {
  for (var n = 0; n < 3; n += 1) {
    if (n === 1) continue;
    if (n === 2) throw new Error("stop");
    steps.push(n);
  }
} catch (err) {
  var message = err.message;
}
switch (message) {
  case "stop": steps.push("caught"); break;
  default: steps.push("miss");
}
export { n, message, steps };
`;
      expectSameAsNative(src, "{ n, message, steps }");
    });

    it("顶层声明与解构默认值的匿名函数保留推断名", () => {
      const src = `const arrow = () => {};
let fn = function () {};
var klass = class {};
if (true) { var nested = () => {}; }
const { a: renamed = () => {} } = {};
const [item = function () {}] = [];
function make() { return () => {}; }
const fromCall = make();
export { arrow, fn, klass, nested, renamed, item, fromCall };
`;
      expectSameAsNative(
        src,
        "{ arrow: arrow.name, fn: fn.name, klass: klass.name, nested: nested.name, renamed: renamed.name, item: item.name, fromCall: fromCall.name }",
      );
    });

    it("typeof、裸 let 与类声明前的访问保持 TDZ 一致", () => {
      const src = `const typeofBefore = (() => {
  try { return typeof late; } catch (error) { return error.name; }
})();
let late;
const readBare = (() => late)();
const classBefore = (() => {
  try { return Klass; } catch (error) { return error.name; }
})();
class Klass {}
const classAfter = typeof Klass;
export { typeofBefore, readBare, classBefore, classAfter };
`;
      expectSameAsNative(
        src,
        "{ typeofBefore, readBare, classBefore, classAfter }",
      );
    });

    it("默认导出表达式与 const 初始化器内的提前访问保持 TDZ 一致", () => {
      const defaultSrc = `export default missing;\nconst missing = 1;\n`;
      expect(() => loadNative(defaultSrc, "1")).toThrow(ReferenceError);
      const defaultCode = obfuscate(defaultSrc, { moduleBody: true }).code;
      expect(() => load(defaultCode, "1")).toThrow(ReferenceError);

      const earlyWriteSrc = `value = 1;\nconst value = 2;\nexport { value };\n`;
      expect(() => loadNative(earlyWriteSrc, "value")).toThrow(ReferenceError);
      const earlyWriteCode = obfuscate(earlyWriteSrc, {
        moduleBody: true,
      }).code;
      expect(() => load(earlyWriteCode, "value")).toThrow(ReferenceError);

      const selfWriteSrc = `const value = (value = 1);\nexport { value };\n`;
      expect(() => loadNative(selfWriteSrc, "value")).toThrow(ReferenceError);
      const selfWriteCode = obfuscate(selfWriteSrc, {
        moduleBody: true,
      }).code;
      expect(() => load(selfWriteCode, "value")).toThrow(ReferenceError);
    });

    it("桥接内部变量避开相近的绑定名", () => {
      const src = `let __bv_bridge_value = 1;
let __bv_bridge_value1 = 2;
let __bv_bridge_current = 3;
let __bv_bridge_current1 = 4;
let __bv_value = 5;
let __bv_bridge = 6;
export function read() {
  return [__bv_bridge_value, __bv_bridge_value1, __bv_bridge_current, __bv_bridge_current1, __bv_value, __bv_bridge];
}
export function write(v) {
  __bv_bridge_value = v;
  __bv_bridge_value1 = v + 1;
  __bv_bridge_current = v + 2;
  __bv_bridge_current1 = v + 3;
  __bv_value = v + 4;
  __bv_bridge = v + 5;
  return read();
}
`;
      expectSameAsNative(src, "{ initial: read(), updated: write(10) }");
    });

    it("生成名避开源码已有的 helper 同名标识符", () => {
      const src = `const __bv_tdz = 1;
let __bv_init = 2;
const __bv_name = 3, __bv_value = 4;
const { __bv_pattern_target, __bv_pattern_value } = {
  __bv_pattern_target: 5,
  __bv_pattern_value: 6,
};
const __bv_default = 7;
const total =
  __bv_tdz + __bv_init + __bv_name + __bv_value + __bv_pattern_target +
  __bv_pattern_value + __bv_default;
export default total;
export { total, __bv_tdz, __bv_init, __bv_name, __bv_value, __bv_pattern_target, __bv_pattern_value, __bv_default };
`;
      expectSameAsNative(
        src,
        "{ total, a: __bv_tdz, b: __bv_init, c: __bv_name, d: __bv_value, e: __bv_pattern_target, f: __bv_pattern_value, g: __bv_default }",
      );
    });

    it("匿名默认导出函数、生成器与类保留推断名 default", () => {
      for (const declaration of [
        "function () {}",
        "function* () {}",
        "class {}",
      ]) {
        const src = `export default ${declaration};\n`;
        const rewritten = rewriteModuleBody(src);
        expect(rewritten.code).toMatchSnapshot();
        const { code } = obfuscate(src, { moduleBody: true });
        expect(load(code, "__bv_default.name")).toBe("default");
      }
    });

    it("宿主写入顶层 let 后 VM 函数立即读到新值", () => {
      // 只有导出绑定才有宿主桥接：宿主写入非导出的顶层 let 在真实模块里也不可见。
      const src = `let value = 2;
export function read() { return value; }
export function inc() { value += 1; return value; }
export { value };
`;
      const resultExpr = `(() => {
  const initial = read();
  value = 10;
  const afterHostWrite = read();
  const incremented = inc();
  return { initial, afterHostWrite, incremented, final: value };
})()`;
      expectSameAsNative(src, resultExpr);
    });

    it("顶层 var 在声明前可读且重复声明不覆盖已有值", () => {
      const src = `const early = [typeof x, String(x)];
var x = 1;
var x;
const later = x;
var y;
var y = 2;
const final = y;
export { early, later, final };
`;
      expectSameAsNative(src, "{ early, later, final }");
    });

    it("顶层 var 解构与 export var 提升一致", () => {
      const src = `const seen = [typeof a, String(a)];
var { a = 2, b: renamed } = { b: 3 };
var [first, ...rest] = [4, 5, 6];
export { seen, a, renamed, first, rest };
`;
      expectSameAsNative(src, "{ seen, a, renamed, first, rest }");
    });

    it("顶层循环头部 let 的每轮绑定与 for-of 解构一致", () => {
      const src = `const fns = [];
for (let i = 0; i < 3; i += 1) fns.push(() => i);
const values = fns.map((fn) => fn());
let total = 0;
for (const [n, m] of [[1, 2], [3, 4]]) total += n * m;
export { values, total };
`;
      expectSameAsNative(src, "{ values, total }");
    });

    it("do...while、标签与控制流一致", () => {
      const src = `let count = 0;
outer: for (let i = 0; i < 4; i += 1) {
  for (let j = 0; j < 4; j += 1) {
    if (j === 1) continue outer;
    if (i === 2) break outer;
    count += i * 10 + j;
  }
}
do { count += 1; } while (count < 10);
export { count };
`;
      expectSameAsNative(src, "count");
    });

    it("导出生成器与委托 yield 一致", () => {
      const src = `function* inner() { yield 1; yield 2; }
export function* outer() { yield 0; yield* inner(); yield 3; }
const values = [...outer()];
export { values };
`;
      expectSameAsNative(src, "values");
    });

    it("类继承表达式、字段与构造顺序一致", () => {
      const src = `const observed = [];
class Base { constructor() { observed.push("base"); } }
class Derived extends Base {
  field = (observed.push("field"), 1);
  constructor() { super(); observed.push("ctor"); }
}
const instance = new Derived();
export { observed, instance, Base };
`;
      expectSameAsNative(
        src,
        "{ observed, value: instance.field, child: instance instanceof Base }",
      );
    });
  });

  it("与 functionName / bytecode 互斥", () => {
    expect(() =>
      obfuscate("const x = 1;", { moduleBody: true, functionName: "f" }),
    ).toThrow(/cannot be combined with functionName/);
    expect(() =>
      obfuscate("const x = 1;", {
        moduleBody: true,
        bytecode: new Uint8Array(),
      }),
    ).toThrow(/cannot be combined with bytecode/);
  });
});
