/**
 * 编译期前移与加载期预计算的回归测试：
 * - 无标签模板字符串在编译期合并常量段、折叠全常量模板；
 * - 位运算计划与 switch 跳转表在 createRuntime 阶段完成解码。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble, serialize } from "@byteveil/core";

import { decode } from "../src/bytecode/decoder.js";
import { predecodeModule } from "../src/runtime/predecode.js";
import { Runtime } from "../src/runtime/vm/runtime.js";
import { expectVMMatchesNative } from "./helpers.js";

describe("编译期前移与加载期预计算", () => {
  it("模板字符串不再生成空串拼接，全常量模板折叠为单条常量", () => {
    const asm = disassemble(
      compile("function f(a,b){ return `a${a}b${b}c`; }", {
        sourceType: "script",
      }).module,
    );
    // 原先每段 quasi 会发 `PUSH_CONST ""`，合并后不应再出现空字符串常量推入。
    expect(asm).not.toMatch(/PUSH_CONST ""/);
    // 每个非空 quasi 段直接作为常量操作数。
    expect(asm).toMatch(/ADD_CONST \d+ ; "b"/);
    expect(asm).toMatch(/ADD_CONST \d+ ; "c"/);

    const constAsm = disassemble(
      compile("function f(){ return `k${1+2}v${true}`; }", {
        sourceType: "script",
      }).module,
    );
    // 全常量模板被折叠，后续 return-const 融合为一条指令，不应再有 ADD。
    expect(constAsm).not.toContain("ADD");
    expect(constAsm).toContain('"k3vtrue"');
  });

  it("模板字符串左折叠与原生求值一致（空 quasi / BigInt）", () => {
    expectVMMatchesNative(
      "function f(a,b){ return `a${a}b${b}c`; }",
      "f",
      [7, 9],
    );
    expectVMMatchesNative("function f(a){ return `${a}${a}`; }", "f", [3]);
    expectVMMatchesNative("function f(){ return `a${1n}b${2n}c`; }", "f");
  });

  it("SWITCH_INT_TABLE 在 Runtime 构造时即完成预解码", () => {
    const { module } = compile(
      `function f(n) {
        switch (n) {
          case 1: return 11;
          case 2: return 22;
          case 3: return 33;
          case 4: return 44;
          case 5: return 55;
          default: return 0;
        }
      }`,
      { sourceType: "script" },
    );
    const runtime = new Runtime(
      predecodeModule(decode(serialize(module))),
      globalThis,
      {},
    );
    // 未执行任何函数前，缓存表已按实际引用的常量索引建好。
    expect(Object.keys(runtime.switchTables).length).toBeGreaterThan(0);
    expect(runtime.callSync(0, undefined, undefined, [2])).toBe(22);
  });

  it("BITWISE_CHAIN 在 Runtime 构造时即完成预解码", () => {
    const { module } = compile(
      `function g(n) {
        let r = 0;
        for (let i = 0; i < n; i++) {
          r = ((r & i) | (i ^ 1)) >>> 1;
          r = r ^ (i & 3);
          r = r & 7;
        }
        return r;
      }`,
      { sourceType: "script" },
    );
    const runtime = new Runtime(
      predecodeModule(decode(serialize(module))),
      globalThis,
      {},
    );
    // 未执行任何函数前，位运算计划已按实际引用的常量索引建好。
    expect(Object.keys(runtime.bitwisePlans).length).toBeGreaterThan(0);
    expect(runtime.callSync(0, undefined, undefined, [10])).toBe(
      (() => {
        let r = 0;
        for (let i = 0; i < 10; i++) {
          r = ((r & i) | (i ^ 1)) >>> 1;
          r = r ^ (i & 3);
          r = r & 7;
        }
        return r;
      })(),
    );
  });
});
