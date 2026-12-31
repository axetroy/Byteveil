/**
 * 属性链两级读取 AOT 融合的差分回归测试。
 *
 * 覆盖：
 * - `load-local o; get-property-const a; get-property-const b` →
 *   `GET_PROPERTY_LOCAL_CONST_CHAIN`（`o.a.b` / `o["a"]["b"]`）
 * - `get-property-local-dynamic o k; get-property-const x` →
 *   `GET_PROPERTY_LOCAL_DYNAMIC_CONST`（`arr[i].x`）
 * - `get-property-const a; get-property-const b` →
 *   `GET_PROPERTY_CONST_CHAIN`（`this.x.y` / `new C().a.b`）
 * - 常量传播把已知常量键替换为字面量后参与属性链融合（`const k = "a"; o[k].b`）
 *
 * 同时验证 getter 调用顺序、空值 / 异常传播、私有键路径、TDZ、平坦帧与
 * Cell 帧、宽操作数与序列化预解码往返。
 */
import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import { collectUsedOpcodes, executeFunction } from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

describe("属性链两级读取融合", () => {
  it("常量键 / 动态键 / 栈顶接收者属性链均融合为单条指令", () => {
    const source = `function f(o, arr, i) {
      const g = (x) => x;
      return [o.a.b, o["a"]["b"], o.a.b.c, arr[i].x, g(o).a.b];
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = collectUsedOpcodes(module);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_CONST_CHAIN)).toBe(true);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_DYNAMIC_CONST)).toBe(true);
    expect(ops.has(OP.GET_PROPERTY_CONST_CHAIN)).toBe(false);
    const o = { a: { b: { c: 3 } } };
    const arr = [{ x: 5 }, { x: 6 }];
    for (const i of [0, 1]) {
      expectVMMatchesNative(source, "f", [o, arr, i]);
    }

    const stackSource = `function f() { return this.x.y; }`;
    const stackCompiled = compile(stackSource, {
      functionName: "f",
      sourceType: "script",
    });
    expect(
      collectUsedOpcodes(stackCompiled.module).has(OP.GET_PROPERTY_CONST_CHAIN),
    ).toBe(true);
    expectVMMatchesNative(stackSource, "f", [], { x: { y: 7 } });

    const newSource = `function f(C) { return new C().a.b; }`;
    const newCompiled = compile(newSource, {
      functionName: "f",
      sourceType: "script",
    });
    expect(
      collectUsedOpcodes(newCompiled.module).has(OP.GET_PROPERTY_CONST_CHAIN),
    ).toBe(true);
    class Holder {
      a: { b: number };
      constructor() {
        this.a = { b: 9 };
      }
    }
    expectVMMatchesNative(newSource, "f", [Holder]);
  });

  it("常量传播替换已知常量键后可参与属性链融合", () => {
    const source = `function f(o) {
      const key = "a";
      return o[key].b;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = collectUsedOpcodes(module);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_CONST_CHAIN)).toBe(true);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_DYNAMIC_CONST)).toBe(false);
    expectVMMatchesNative(source, "f", [{ a: { b: 2 } }]);
    expectVMMatchesNative(source, "f", [{ a: { b: "x" } }]);
  });

  it("getter 调用顺序、空值检查与异常传播与原生一致", () => {
    const source = `function f(o) {
      const log = [];
      const b = { get b() { log.push("b"); return 2; } };
      const p = { get a() { log.push("a"); return b; } };
      const r = p.a.b;
      let err = "";
      try {
        o.a.b;
      } catch (e) {
        err += e.constructor.name;
      }
      const thrower = {
        get a() {
          log.push("t");
          throw new RangeError("boom");
        },
        get b() {
          log.push("never");
          return 1;
        },
      };
      try {
        thrower.a.b;
      } catch (e) {
        err += "," + (e instanceof RangeError ? "RangeError" : "other");
      }
      return [r, log.join(""), err].join("|");
    }`;
    for (const o of [null, undefined, {}, { a: null }, { a: { b: 1 } }]) {
      expectVMMatchesNative(source, "f", [o]);
    }
    const throwsSource = `function f(o) { return o.a.b; }`;
    for (const o of [null, undefined, {}, { a: null }]) {
      expectVMThrows(throwsSource, "f", "TypeError", [o]);
    }
  });

  it("私有 mangled 键在属性链中仍走品牌校验", () => {
    const source = `function f(o) { return o["__bvPfoo"].b; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(
      collectUsedOpcodes(module).has(OP.GET_PROPERTY_LOCAL_CONST_CHAIN),
    ).toBe(true);
    expectVMMatchesNative(source, "f", [{ __bvPfoo: { b: 5 } }]);
    expectVMThrows(source, "f", "TypeError", [{}]);
  });

  it("属性链保持 TDZ 检查", () => {
    const source = `function f() {
      return o.a.b;
      let o = { a: { b: 1 } };
    }`;
    expectVMThrows(source, "f", "ReferenceError");
    const source2 = `function f(o) {
      return o[k].x;
      let k = "a";
    }`;
    expectVMThrows(source2, "f", "ReferenceError", [{ a: { x: 1 } }]);
  });

  it("Cell 帧与平坦帧均正确执行属性链指令", () => {
    const flatSource = `function f(o, arr, i) {
      return o.a.b + arr[i].x + this.p.q;
    }`;
    const cellSource = `function f(o, arr, i) {
      const k = 1;
      let base = k - 1;
      return o.a.b + arr[i + base].x + this.p.q;
    }`;
    for (const source of [flatSource, cellSource]) {
      expectVMMatchesNative(source, "f", [{ a: { b: 1 } }, [{ x: 2 }], 0], {
        p: { q: 4 },
      });
      expectVMMatchesNative(
        source,
        "f",
        [{ a: { b: "a" } }, [{ x: "b" }, { x: "c" }], 1],
        { p: { q: "d" } },
      );
    }
  });

  it("宽操作数与序列化预解码往返", () => {
    const declarations = Array.from(
      { length: 260 },
      (_, i) => `let v${i} = ${i};`,
    ).join("\n");
    const source = `function f(C, o, arr, i) {
      ${declarations}
      const g = (x) => x;
      return [o.a.b, arr[i].x, g(o).a.b, new C().a.b, v259];
    }`;
    const compiled = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(compiled.module.operandWidth).toBe(2);
    const ops = collectUsedOpcodes(compiled.module);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_CONST_CHAIN)).toBe(true);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_DYNAMIC_CONST)).toBe(true);
    expect(ops.has(OP.GET_PROPERTY_CONST_CHAIN)).toBe(true);

    const decoded = decode(serialize(compiled.module));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    class Holder {
      a: { b: number };
      constructor() {
        this.a = { b: 7 };
      }
    }
    const args = [Holder, { a: { b: 3 } }, [{ x: 4 }, { x: 5 }], 1];
    const nativeFn = new Function(`${source}\nreturn f;`)() as (
      this: unknown,
      ...a: unknown[]
    ) => unknown;
    const expected = nativeFn(...args);
    const vm = executeFunction(decoded, 0, { args });
    expect(vm).toEqual(expected);
    expect(executeFunction(predecoded, 0, { args })).toEqual(expected);
  });

  it("属性链融合不影响相邻表达式的栈深度", () => {
    const source = `function f(o, arr, i) {
      return [o.a.b + 1, arr[i].x * 2, o.a.b === arr[i].x ? 3 : 4];
    }`;
    for (const args of [
      [{ a: { b: 1 } }, [{ x: 1 }], 0],
      [{ a: { b: 2 } }, [{ x: 3 }], 0],
      [{ a: { b: "s" } }, [{ x: "s" }], 0],
    ]) {
      expectVMMatchesNative(source, "f", args);
    }
  });
});
