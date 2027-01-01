/**
 * 属性写入 / 复合赋值 AOT 融合的差分回归测试。
 *
 * 覆盖：
 * - `load-local2 obj key; load-local value; set-property` → `set-property-local`
 * - `get-property-local-dynamic; load-local source; binary; store-local; set-property-local`
 *   → `prop-accum-local`
 * - `get-property-local-dynamic; binary-const; store-local; set-property-local`
 *   → `prop-accum-const-local`
 *
 * 同时验证新指令的运行时顺序与 `SET_PROPERTY` / `GET_PROPERTY_LOCAL_DYNAMIC`
 * 完全一致（getter / setter / Reflect.set / 严格模式 / 原始值 receiver / TDZ），
 * 以及平坦帧、宽操作数与序列化往返。
 */
import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import {
  collectUsedOpcodes,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative } from "./helpers.js";

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("属性写入 / 复合赋值融合", () => {
  it("o.a = v 与 a[i] = v 融合成 set-property-local / set-property-local-const", () => {
    const constKeyCases: [string, unknown[]][] = [
      [`function f(v) { const o = {}; o.a = v; return o.a; }`, [1]],
      [`function f(v) { const o = {}; o["a"] = v; return o.a; }`, [2]],
    ];
    for (const [source, args] of constKeyCases) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(irOps(source)).toContain("set-property-local-const");
      expect(collectUsedOpcodes(module).has(OP.SET_PROPERTY_CONST_LOCAL)).toBe(
        true,
      );
      expectVMMatchesNative(source, "f", args);
    }
    const dynamicKeyCases: [string, unknown[]][] = [
      [
        `function f(i, v) { const a = [0, 0]; a[i] = v; return a.join(","); }`,
        [1, 3],
      ],
    ];
    for (const [source, args] of dynamicKeyCases) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(irOps(source)).toContain("set-property-local");
      expect(collectUsedOpcodes(module).has(OP.SET_PROPERTY_LOCAL)).toBe(true);
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("动态键写入的 copy-local 折叠进 set-property-local 且保持求值顺序", () => {
    const TEMP_BINDING_BASE = 0x40000000;
    // 语句位置：三条 copy-local 全部被吃掉，写入直接引用原槽位。
    {
      const { ir } = compile(
        `function f(i, v) { const a = [0, 0]; a[i] = v; return a.join(","); }`,
        { functionName: "f", sourceType: "script" },
      );
      const instructions = ir.blocks.flatMap((block) => block.instructions);
      const write = instructions.find(
        (instruction) => instruction.op === "set-property-local",
      );
      expect(write).toBeDefined();
      expect(
        instructions.some((instruction) => instruction.op === "copy-local"),
      ).toBe(false);
      if (write?.op === "set-property-local") {
        for (const binding of [write.obj, write.key, write.value]) {
          expect(binding).toBeLessThan(TEMP_BINDING_BASE);
        }
      }
    }
    // 值位置：值临时槽还有其他读取时不折叠值拷贝，对象 / 键可折叠时仍保持语义。
    {
      const { ir } = compile(
        `function f(i, v) { const a = []; return (a[i] = v); }`,
        { functionName: "f", sourceType: "script" },
      );
      const instructions = ir.blocks.flatMap((block) => block.instructions);
      expect(
        instructions.some(
          (instruction) => instruction.op === "set-property-local",
        ),
      ).toBe(true);
    }
    const cases: [string, unknown[]][] = [
      // 键与值来自同一槽位。
      [`function f(a, i) { a[i] = i; return a; }`, [[0, 0], 1]],
      // 赋值表达式返回值。
      [`function f(i, v) { const a = []; return (a[i] = v); }`, [1, 5]],
      [
        `function f(i, v) { const a = []; const r = (a[i] = v); return [r, a]; }`,
        [1, 5],
      ],
      // 赋值表达式链式使用。
      [
        `function f(i, v) { const a = []; let b = (a[i] = v) + 1; return [b, a]; }`,
        [0, 2],
      ],
      // 键转换与 RHS 求值顺序。
      [
        `function f() {
          const log = [];
          const target = new Proxy({}, {
            set(t, k, v, r) {
              log.push("set:" + k + ":" + v + ":" + (r === target));
              t[k] = v;
              return true;
            },
          });
          const key = { toString() { log.push("key"); return "a"; } };
          target[key] = (log.push("rhs"), 3);
          return log.join(",");
        }`,
        [],
      ],
      // 对象槽 TDZ。
      [
        `function f(i) {
          const keep = () => a;
          try { a[i] = 1; } catch (e) {
            return e.constructor.name + ":" + typeof keep;
          }
          let a = [];
          return "ok";
        }`,
        [0],
      ],
      // 值槽 TDZ。
      [
        `function f(i) {
          const keep = () => v;
          const a = [];
          try { a[i] = v; } catch (e) {
            return e.constructor.name + ":" + typeof keep;
          }
          let v = 1;
          return "ok";
        }`,
        [0],
      ],
      // 严格模式下写入冻结对象抛 TypeError。
      [
        `function f(i, v) {
          "use strict";
          const a = Object.freeze([1]);
          try { a[i] = v; } catch (e) { return e.constructor.name; }
        }`,
        [0, 2],
      ],
      // 原始值与 null / undefined 基对象。
      [
        `function f(k, v) {
          "use strict";
          let s = 1;
          try { s[k] = v; } catch (e) { return e.constructor.name; }
        }`,
        ["a", 2],
      ],
      [
        `function f(o, k, v) {
          try { o[k] = v; } catch (e) { return e.constructor.name; }
        }`,
        [null, "a", 2],
      ],
    ];
    for (const [source, args] of cases) {
      expect(irOps(source)).toContain("set-property-local");
      expectVMMatchesNative(source, "f", args);
    }
    // 平坦帧下同样折叠且语义一致。
    {
      const source = `function f(i, v) { var a = [0, 0]; a[i] = v; return a; }`;
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(module.functions[0]!.flags & 1024).toBe(1024);
      expect(collectUsedOpcodes(module).has(OP.SET_PROPERTY_LOCAL)).toBe(true);
      expectVMMatchesNative(source, "f", [1, 7]);
    }
  });

  it("复合赋值融合成 prop-accum-local / prop-accum-const-local 及对应 opcode", () => {
    const localCases: [string, number][] = [
      [
        `function f(v) { const o = { a: 10 }; o.a += v; return o.a; }`,
        OP.PROP_ACCUM_ADD_LOCAL,
      ],
      [
        `function f(v) { const o = { a: 10 }; o.a -= v; return o.a; }`,
        OP.PROP_ACCUM_SUB_LOCAL,
      ],
      [
        `function f(v) { const o = { a: 10 }; o.a *= v; return o.a; }`,
        OP.PROP_ACCUM_MUL_LOCAL,
      ],
      [
        `function f(v) { const o = { a: 10 }; o.a /= v; return o.a; }`,
        OP.PROP_ACCUM_DIV_LOCAL,
      ],
      [
        `function f(v) { const o = { a: 10 }; o.a %= v; return o.a; }`,
        OP.PROP_ACCUM_MOD_LOCAL,
      ],
    ];
    for (const [source, opcode] of localCases) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(irOps(source)).toContain("prop-accum-local");
      expect(collectUsedOpcodes(module).has(opcode)).toBe(true);
      expectVMMatchesNative(source, "f", [3]);
    }
    const constCases: [string, number][] = [
      [
        `function f() { const o = { a: 10 }; o.a += 1; return o.a; }`,
        OP.PROP_ACCUM_ADD_CONST_LOCAL,
      ],
      [
        `function f() { const o = { a: 10 }; o.a -= 1; return o.a; }`,
        OP.PROP_ACCUM_SUB_CONST_LOCAL,
      ],
      [
        `function f() { const o = { a: 10 }; o.a *= 2; return o.a; }`,
        OP.PROP_ACCUM_MUL_CONST_LOCAL,
      ],
      [
        `function f() { const o = { a: 10 }; o.a /= 2; return o.a; }`,
        OP.PROP_ACCUM_DIV_CONST_LOCAL,
      ],
      [
        `function f() { const o = { a: 10 }; o.a %= 3; return o.a; }`,
        OP.PROP_ACCUM_MOD_CONST_LOCAL,
      ],
    ];
    for (const [source, opcode] of constCases) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(irOps(source)).toContain("prop-accum-const-local");
      expect(collectUsedOpcodes(module).has(opcode)).toBe(true);
      expectVMMatchesNative(source, "f", []);
    }
  });

  it("下标属性复合赋值与值位置结果保持原生语义", () => {
    const cases: [string, unknown[]][] = [
      [`function f(i, v) { const a = [1, 2]; a[i] += v; return a; }`, [1, 5]],
      [`function f(v) { const o = { a: 1 }; return (o.a += v); }`, [2]],
      [
        `function f(v) { const o = {}; let r = (o.a = v); return [r, o.a]; }`,
        [7],
      ],
      [
        `function f(v) { const o = { a: 10 }; let r = (o.a -= v); return [r, o.a]; }`,
        [3],
      ],
      [`function f() { const o = { a: 5 }; return o.a++; }`, []],
      [`function f() { const o = { a: 5 }; return ++o.a; }`, []],
      [`function f(v) { const o = { a: 0 }; o.a ||= v; return o.a; }`, [9]],
      [`function f(v) { const o = { a: null }; o.a ??= v; return o.a; }`, [9]],
      [`function f(v) { const o = { a: 1 }; o.a &&= v; return o.a; }`, [9]],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("getter / setter / valueOf / Reflect.set 的求值顺序与原生一致", () => {
    const cases: [string, unknown[]][] = [
      // 复合赋值：getter 先于 RHS 求值，valueOf 先于 setter。
      [
        `function f(o) {
          const log = [];
          const rhs = { valueOf() { log.push("valueOf"); return 2; } };
          const target = {
            get a() { log.push("get"); return 10; },
            set a(v) { log.push("set:" + v); },
          };
          target.a += rhs;
          return log.join(",");
        }`,
        [],
      ],
      // RHS 抛错时不执行 setter。
      [
        `function f() {
          let setCalls = 0;
          const target = {
            get a() { return 1; },
            set a(v) { setCalls++; },
          };
          try {
            target.a += (() => { throw new Error("boom"); })();
          } catch (e) {
            return [e.message, setCalls];
          }
        }`,
        [],
      ],
      // getter 抛错时 RHS 不求值。
      [
        `function f() {
          let rhsCalls = 0;
          const target = {
            get a() { throw new Error("get-fail"); },
            set a(v) {},
          };
          try {
            target.a += (rhsCalls++, 1);
          } catch (e) {
            return [e.message, rhsCalls];
          }
        }`,
        [],
      ],
      // 简单赋值：键转换推迟到 RHS 之后，setter 收到最终值。
      [
        `function f(o) {
          const log = [];
          const key = { toString() { log.push("key"); return "a"; } };
          o[key] = (log.push("rhs"), 3);
          return log.join(",") + ":" + o.a;
        }`,
        [{}],
      ],
      // 原始值基对象：非严格模式静默忽略，严格模式抛 TypeError。
      [
        `function f() {
          let s = 1;
          s.a = 2;
          s.a += 1;
          return String(s);
        }`,
        [],
      ],
      [
        `function f() {
          "use strict";
          let s = 1;
          try { s.a = 2; } catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      // 冻结对象：严格模式抛 TypeError，非严格模式忽略。
      [
        `function f() {
          "use strict";
          const o = Object.freeze({ a: 1 });
          try { o.a = 2; } catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      [
        `function f() {
          const o = Object.freeze({ a: 1 });
          o.a = 2;
          o.a += 3;
          return o.a;
        }`,
        [],
      ],
      // null / undefined 基对象：读写都抛 TypeError。
      [
        `function f() {
          let o = null;
          try { o.a = 1; } catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      [
        `function f() {
          let o = undefined;
          try { o.a += 1; } catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      // BigInt 与字符串的复合赋值。
      [
        `function f(v) { const o = { a: 1n }; o.a += v; return String(o.a); }`,
        [2n],
      ],
      [`function f() { const o = { a: "y" }; o.a += "x"; return o.a; }`, []],
      [
        `function f(v) { const o = { a: 2n }; o.a *= v; return String(o.a); }`,
        [3n],
      ],
      // valueOf 期间改写属性：写回使用运算后的新值。
      [
        `function f() {
          const o = { a: 5 };
          const v = { valueOf() { o.a = 100; return 1; } };
          o.a += v;
          return o.a;
        }`,
        [],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("平坦帧下使用新指令并保持语义", () => {
    const source = `function f(o, v) { var x = 0; o.a = v; o.b += 1; o.c = x; return o; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions[0]!.flags & 1024).toBe(1024);
    expect(
      collectUsedOpcodes(module).has(OP.SET_PROPERTY_LOCAL) ||
        collectUsedOpcodes(module).has(OP.PROP_ACCUM_ADD_CONST_LOCAL),
    ).toBe(true);
    expectVMMatchesNative(source, "f", [{ a: 0, b: 1, c: 0 }, 5]);
  });

  it("set-property-local-const 的访问器 / Proxy / 严格模式 / 原始值 / 空值语义与原生一致", () => {
    const cases: [string, unknown[]][] = [
      // 原型链上的 setter 收到原始对象作为 receiver。
      [
        `function f(v) {
          const proto = {
            get x() { return this._x; },
            set x(v) { this._x = v * 2; },
          };
          const o = Object.create(proto);
          o.x = v;
          return [o._x, Object.hasOwn(o, "x")];
        }`,
        [3],
      ],
      // Proxy set trap 收到代理作为 receiver，且写入顺序不变。
      [
        `function f(v) {
          const log = [];
          const p = new Proxy({}, {
            set(t, k, val, r) {
              log.push(k + ":" + val + ":" + (r === p));
              t[k] = val;
              return true;
            },
          });
          p.a = v;
          return log.join(",") + ":" + p.a;
        }`,
        [7],
      ],
      // 只有 getter：严格模式抛 TypeError，非严格模式静默忽略。
      [
        `function f(v) {
          "use strict";
          const o = { get a() { return 1; } };
          try { o.a = v; } catch (e) { return e.constructor.name; }
        }`,
        [2],
      ],
      [
        `function f(v) {
          const o = { get a() { return 1; } };
          o.a = v;
          return o.a;
        }`,
        [2],
      ],
      // 冻结 / 只读数据属性。
      [
        `function f(v) {
          const o = Object.freeze({ a: 1 });
          o.a = v;
          return o.a;
        }`,
        [2],
      ],
      [
        `function f(v) {
          "use strict";
          const o = Object.defineProperty({}, "a", {
            value: 1,
            writable: false,
          });
          try { o.a = v; } catch (e) { return e.constructor.name; }
        }`,
        [2],
      ],
      // 原始值 receiver：非严格静默忽略，严格模式抛 TypeError。
      [
        `function f(v) {
          let s = "x";
          s.a = v;
          return String(s);
        }`,
        [2],
      ],
      [
        `function f(v) {
          "use strict";
          try { let s = "x"; s.a = v; } catch (e) { return e.constructor.name; }
        }`,
        [2],
      ],
      // null / undefined 基对象抛 TypeError。
      [
        `function f(v) {
          const o = null;
          try { o.a = v; } catch (e) { return e.constructor.name; }
        }`,
        [2],
      ],
      [
        `function f(v) {
          const o = undefined;
          try { o.a = v; } catch (e) { return e.constructor.name; }
        }`,
        [2],
      ],
      // 数字键与 `__proto__` 常量键。
      [
        `function f(v) {
          const o = {};
          o[0] = v;
          return [o[0], Object.keys(o).join(",")];
        }`,
        [4],
      ],
      [
        `function f(v) {
          const o = {};
          const proto = { z: v };
          o["__proto__"] = proto;
          return [Object.getPrototypeOf(o) === proto, o.z];
        }`,
        [5],
      ],
      // 赋值表达式保留结果（值槽还有其他读取时保留 copy 分支）。
      [
        `function f(v) {
          const o = {};
          const r = (o.a = v);
          return [r, o.a];
        }`,
        [9],
      ],
      // Cell 帧：对象槽 TDZ 与值槽 TDZ 都抛 ReferenceError。
      [
        `function f(v) {
          const keep = () => obj;
          try { obj.a = v; } catch (e) {
            return e.constructor.name + ":" + typeof keep;
          }
          let obj = {};
          return "ok";
        }`,
        [1],
      ],
      [
        `function f() {
          const keep = () => v;
          const o = {};
          try { o.a = v; } catch (e) {
            return e.constructor.name + ":" + typeof keep;
          }
          let v = 1;
          return "ok";
        }`,
        [],
      ],
    ];
    for (const [source, args] of cases) {
      expect(irOps(source)).toContain("set-property-local-const");
      expectVMMatchesNative(source, "f", args);
    }
    // 值还要参与后续运算时不强行融合，保持求值顺序一致。
    expectVMMatchesNative(
      `function f(v) { const o = {}; return (o.a = v + 1) * 2; }`,
      "f",
      [9],
    );
  });

  it("set-property-local-const 常量池扰动、序列化往返与预解码后语义不变", () => {
    const source = `function f(o, v) {
      o.a = v;
      o["b"] = v + 1;
      const p = {};
      p.total = v;
      return [o.a, o.b, p.total];
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("set-property-local-const");
    expect(collectUsedOpcodes(module).has(OP.SET_PROPERTY_CONST_LOCAL)).toBe(
      true,
    );
    const permuted = permuteConstantPool(module, 17);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    expect(executeFunction(predecoded, 0, { args: [{}, 3] })).toEqual([
      3, 4, 3,
    ]);
    expectVMMatchesNative(source, "f", [{}, 3]);
  });

  it("宽操作数、序列化往返与预解码后语义不变", () => {
    const decls = Array.from(
      { length: 260 },
      (_, k) => `let v${k} = ${k};`,
    ).join("");
    const use = Array.from({ length: 260 }, (_, k) => `o.p${k} = v${k};`).join(
      "",
    );
    const source = `function f(v) { ${decls} const o = { total: 1 }; ${use} o.total += v; return o.total; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("set-property-const-local");
    expect(irOps(source)).toContain("prop-accum-local");
    expect(collectUsedOpcodes(module).has(OP.SET_PROPERTY_CONST2_LOCAL)).toBe(
      true,
    );
    expect(module.operandWidth).toBe(2);
    const decoded = decode(serialize(module));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    const vmResult = executeFunction(predecoded, 0, { args: [4] });
    expect(vmResult).toBe(5);
    expectVMMatchesNative(source, "f", [4]);
  });
});
