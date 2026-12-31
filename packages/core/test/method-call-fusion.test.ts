/**
 * 方法调用与接收者保留融合（DUP_GET_PROPERTY_CONST / CALL_METHOD_CONST）。
 *
 * `dup; get-property-const key` 合并为保留接收者并读常量键属性的单条指令；
 * 紧随零实参 `call` 时进一步合并为方法调用。语义覆盖 getter 求值顺序、
 * this 绑定、非函数 / 空接收者抛错、生成器方法、宿主方法。
 */
import { describe, expect, it } from "vitest";

import { OP, compile, disassemble } from "@byteveil/core";
import { collectUsedOpcodes, executeFunction } from "@byteveil/core/advanced";

import { expectVMMatchesNative } from "./helpers.js";

function assembly(source: string, name = "f"): string {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  return disassemble(module);
}

describe("方法调用融合", () => {
  it("零实参方法调用发射 CALL_METHOD_CONST，带实参发射 DUP_GET_PROPERTY_CONST", () => {
    const zero = `function f() { const o = { x: 3, get() { return this.x * 2; } }; return o.get(); }`;
    const zeroModule = compile(zero, {
      functionName: "f",
      sourceType: "script",
    }).module;
    expect(assembly(zero)).toContain("CALL_METHOD_CONST");
    expect(collectUsedOpcodes(zeroModule).has(OP.CALL_METHOD_CONST)).toBe(true);

    const withArg = `function f(o) { return o.add(2); }`;
    const withArgModule = compile(withArg, {
      functionName: "f",
      sourceType: "script",
    }).module;
    expect(assembly(withArg)).toContain("DUP_GET_PROPERTY_CONST");
    expect(
      collectUsedOpcodes(withArgModule).has(OP.DUP_GET_PROPERTY_CONST),
    ).toBe(true);
  });

  it("this 绑定、getter、非函数 / 空接收者与生成器方法与原生一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `function f() { const o = { x: 3, get() { return this.x * 2; } }; return o.get(); }`,
        [],
      ],
      [
        `function f() { const o = { get m() { return () => this.v; }, v: 7 }; return o.m(); }`,
        [],
      ],
      [
        `function f() { const o = { get m() { throw new RangeError("boom"); } }; try { o.m(); return 0; } catch (e) { return e.constructor.name; } }`,
        [],
      ],
      [
        `function f() { const o = { m: 5 }; try { o.m(); return 0; } catch (e) { return e.constructor.name; } }`,
        [],
      ],
      [
        `function f() { const o = {}; try { o.missing(); return 0; } catch (e) { return e.constructor.name; } }`,
        [],
      ],
      [
        `function f() { const o = null; try { o.m(); return 0; } catch (e) { return e.constructor.name; } }`,
        [],
      ],
      [`function f() { let s = "abc"; return s.toUpperCase(); }`, []],
      [`function f() { const a = [1, 2, 3]; return a.pop(); }`, []],
      [
        `function f() { class C { constructor() { this.v = 4; } m() { return this.v; } } return new C().m(); }`,
        [],
      ],
      [
        `function f() { class C { *gen() { yield 1; yield 2; } } const it = new C().gen(); return it.next().value + it.next().value; }`,
        [],
      ],
      [
        `function f() { class C { m() { return this; } } const c = new C(); return c.m() === c; }`,
        [],
      ],
      [
        `function f() { const o = { m() { return 1; } }; return o.m() + o.m(); }`,
        [],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("实参求值顺序与抛错时机不受融合影响", () => {
    const source = `function f(log) {
      const o = {
        get m() { log.push("get"); return (a, b) => { log.push("call"); return a + b; }; },
      };
      const arg = (name) => { log.push(name); return 2; };
      const r = o.m(arg("a"), arg("b"));
      return [r, log.join(",")];
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const log: string[] = [];
    const vmResult = executeFunction(module, 0, { args: [log] }) as [
      number,
      string,
    ];
    const nativeLog: string[] = [];
    const nativeResult = new Function(`${source}; return f;`)()(nativeLog) as [
      number,
      string,
    ];
    expect(vmResult[0]).toBe(nativeResult[0]);
    expect(vmResult[1]).toBe(nativeResult[1]);
    expect(log).toEqual(nativeLog);
  });
});
