import { describe, expect, it } from "vitest";

import { AcornParserAdapter } from "@byteveil/core";
import { mangleModuleBindings } from "../src/obfuscate/mangle.js";

function mangle(source: string, seed: number): string {
  return mangleModuleBindings(source, {
    sourceType: "module",
    ecmaVersion: "latest",
    seed,
  });
}

function assertParses(source: string): void {
  expect(() =>
    new AcornParserAdapter().parse(source, {
      sourceType: "module",
      ecmaVersion: "latest",
      preserveComments: false,
    }),
  ).not.toThrow();
}

describe("模块顶层绑定重命名", () => {
  it("不同 seed 下生成的标识符都是合法的，且不出现负号", () => {
    // seed=2026 下旧实现最后一次异或回到有符号 32 位，toString(36) 会产生
    // `_$-xxxx` 这样的非法标识符，导致后续解析报 Unexpected token。
    const bindings = Array.from({ length: 24 }, (_, i) => `v${i} = ${i}`);
    const sum = Array.from({ length: 24 }, (_, i) => `v${i}`).join(" + ");
    const source = `const ${bindings.join(", ")};\nexport const total = ${sum};\n`;

    for (const seed of [1, 7, 2026, 0x5b5b5b5b, 0xdeadbeef, 0xffffffff]) {
      const output = mangle(source, seed);
      expect(output).not.toMatch(/_+[$\w]*-/);
      expect(output).not.toMatch(/\bv0\b/);
      assertParses(output);
    }
  });

  it("__proto__ 简写属性改名后仍是自有数据属性而不是设置原型", () => {
    const source = `
const __proto__ = 1;
globalThis.__bvMangleProbeOwn = Object.hasOwn({ __proto__ }, "__proto__");
globalThis.__bvMangleProbeValue = ({ __proto__ }).__proto__;
`;
    const output = mangle(source, 2026);
    expect(output).not.toContain("const __proto__ = 1;");
    expect(output).toContain('["__proto__"]');

    try {
      new Function(output)();
      expect((globalThis as Record<string, unknown>).__bvMangleProbeOwn).toBe(
        true,
      );
      expect((globalThis as Record<string, unknown>).__bvMangleProbeValue).toBe(
        1,
      );
    } finally {
      delete (globalThis as Record<string, unknown>).__bvMangleProbeOwn;
      delete (globalThis as Record<string, unknown>).__bvMangleProbeValue;
    }
  });

  it("模块里存在 eval 引用时跳过改名，非引用的 eval 属性不影响", () => {
    const withEval = `const secret = 1;\nexport const value = eval("secret");\n`;
    expect(mangle(withEval, 2026)).toBe(withEval);

    const propertyEval = `
const secret = 1;
const box = { eval: secret };
globalThis.__bvMangleEvalProp = box.eval;
`;
    const output = mangle(propertyEval, 2026);
    expect(output).not.toContain("secret");
    try {
      new Function(output)();
      expect((globalThis as Record<string, unknown>).__bvMangleEvalProp).toBe(
        1,
      );
    } finally {
      delete (globalThis as Record<string, unknown>).__bvMangleEvalProp;
    }
  });

  it("顶层块内提升到模块作用域的 var 也会改名", () => {
    const source = `if (true) { var secret = 1; }
export function read() { return secret; }
`;
    const output = mangle(source, 2026);
    expect(output).not.toContain("secret");
    assertParses(output);
  });

  it("using 绑定不参与改名，普通绑定仍会改名", () => {
    const source = `using keep = acquire();
const secret = 1;
export { keep, secret };
`;
    const output = mangle(source, 2026);
    expect(output).toContain("using keep = acquire();");
    expect(output).not.toContain("const secret = 1;");
    assertParses(output);
  });

  it("生成的标识符避开源码已占用名且彼此不重复", () => {
    // seed=2026 的第一个候选名是 _$1phgp8y；源码里预先声明同名函数制造碰撞。
    const source = `function _$1phgp8y() { return 10; }
const secret = 3;
const other = 4;
globalThis.__bvMangleCollisionProbe =
  secret + other + _$1phgp8y();
`;
    const output = mangle(source, 2026);
    expect(output).not.toContain("secret");
    expect(output).not.toContain("other");
    // 原有函数声明保留，生成的 const 名不与它或彼此相同。
    expect(output).toContain("function _$1phgp8y()");
    const declared = [...output.matchAll(/const (_\$[0-9a-z_]+)/g)].map(
      (match) => match[1],
    );
    expect(declared).toHaveLength(2);
    expect(new Set(declared).size).toBe(declared.length);
    expect(declared).not.toContain("_$1phgp8y");
    assertParses(output);

    try {
      new Function(output)();
      expect(
        (globalThis as Record<string, unknown>).__bvMangleCollisionProbe,
      ).toBe(17);
    } finally {
      delete (globalThis as Record<string, unknown>).__bvMangleCollisionProbe;
    }
  });

  it("全量虚拟化 playground 示例在 seed=2026 下产物可继续解析", () => {
    const source = `// 勾选“虚拟化整个模块”后，模块体的顶层语句会整体进入虚拟函数。
export const TAX = 0.2;
let total = 0;

function add(price) {
  const withTax = price * (1 + TAX);
  total += withTax;
  return withTax;
}

const first = add(100);
const second = add(50);

export { total };
console.log("first =", first);
console.log("second =", second);
console.log("total =", total);`;

    const output = mangle(source, 2026);
    expect(output).not.toContain("-");
    expect(output).not.toContain("TAX = 0.2");
    expect(output).not.toContain("first = add");
    assertParses(output);
  });
});
