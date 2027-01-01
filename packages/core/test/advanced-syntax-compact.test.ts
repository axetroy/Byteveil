/**
 * 高级语法 AOT 优化（三）：静态键对象字面量、常量键值属性写入与循环程序嵌套累加。
 *
 * 覆盖：
 * - `MAKE_OBJECT_KEYS`：静态键只压入属性值、键随指令编码；重复键 / 数字键 /
 *   属性顺序 / 原型 setter 屏蔽 / 求值顺序 / 标量替换 / 常量池扰动往返；
 * - `SET_PROPERTY_CONST2_LOCAL`：常量键 + 常量值属性写入的访问器 / Proxy /
 *   严格模式 / 原始值 / 空值 / TDZ / 宽操作数语义；
 * - 程序计划新的寄存器式 mini 指令（assign / binary-local / binary-const-local /
 *   accum-nested / accum-nested-const / accum-nested3）：生成断言、平坦帧与
 *   Cell 帧、TDZ / const 写保护、字符串拼接结合顺序与 valueOf 求值顺序。
 */
import { describe, expect, it } from "vitest";

import {
  OP,
  compile,
  decode,
  disassemble,
  serialize,
  validateModule,
} from "@byteveil/core";
import {
  collectUsedOpcodes,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

function programOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  const ops: string[] = [];
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) {
      if (instruction.op === "loop-plan" && instruction.kind === "program") {
        for (const op of instruction.program) ops.push(op.op);
      }
    }
  }
  return ops;
}

describe("静态键对象字面量 MAKE_OBJECT_KEYS", () => {
  it("静态键不再压栈，生成 make-object-keys 与对应 opcode", () => {
    const source = `function f(a, b) { return { x: a, y: b }; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("make-object-keys");
    expect(collectUsedOpcodes(module).has(OP.MAKE_OBJECT_KEYS)).toBe(true);
    expect(disassemble(module)).toContain("MAKE_OBJECT_KEYS");
    expectVMMatchesNative(source, "f", [1, "two"]);
  });

  it("重复键 / 数字键 / 特殊字符串键与属性顺序与原生一致", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f() {
          const o = { a: 1, "2": 2, a: 3, 2: 4, "3": 5, 3: 6 };
          return [o.a, o[2], o[3], Object.keys(o).join(",")];
        }`,
        [],
      ],
      [
        `function f(a) {
          const o = { "": a, "a b": a + 1, "\\n": a + 2, default: a + 3, 1e3: a + 4 };
          return [o[""], o["a b"], o["\\n"], o["default"], o["1000"], Object.keys(o).join("|")];
        }`,
        [7],
      ],
      [
        `function f(a) {
          const o = { p0: a, p1: a + 1, p2: a + 2, p3: a + 3, p4: a + 4, p5: a + 5 };
          return [o.p0, o.p3, o.p5, Object.keys(o).join(",")];
        }`,
        [4],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("属性定义走 CreateDataProperty，不触发 Object.prototype 上的 setter", () => {
    const defineSetter = (): void => {
      Object.defineProperty(Object.prototype, "bvProbe", {
        configurable: true,
        set() {
          throw new Error("inherited setter must not run");
        },
      });
    };
    const cleanup = (): void => {
      delete (Object.prototype as Record<string, unknown>).bvProbe;
    };

    // 短的紧凑路径（<= 4 键）与通用 defineProperty 路径（> 4 键）都要覆盖。
    const sources = [
      `function f(v) {
        const o = { bvProbe: v, other: v + 1 };
        return [o.bvProbe, o.other, Object.hasOwn(o, "bvProbe")];
      }`,
      `function f(v) {
        const o = { a: v, b: v + 1, c: v + 2, d: v + 3, bvProbe: v + 4, e: v + 5 };
        return [o.bvProbe, o.e, Object.hasOwn(o, "bvProbe")];
      }`,
    ];
    defineSetter();
    try {
      for (const source of sources) {
        expectVMMatchesNative(source, "f", [3]);
      }
    } finally {
      cleanup();
    }
  });

  it("属性值按源码顺序求值，位置不因键编码改变", () => {
    const source = `function f(a) {
      const log = [];
      const o = {
        x: (log.push("x"), a),
        y: (log.push("y"), a * 2),
        z: (log.push("z"), a + 3),
      };
      return [log.join(","), o.x, o.y, o.z];
    }`;
    expectVMMatchesNative(source, "f", [5]);
  });

  it("计算键 / 访问器 / 方法 / 展开 / __proto__ / 匿名函数回退语义不变", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(k, a) { const o = { [k]: a, b: a + 1 }; return [o[k], o.b]; }`,
        ["z", 3],
      ],
      [
        `function f(a) { const o = { get x() { return a; }, y: a + 1 }; return [o.x, o.y]; }`,
        [5],
      ],
      [
        `function f(a) { const o = { m() { return a; }, y: a + 1 }; return [o.m(), o.y]; }`,
        [5],
      ],
      [
        `function f(a) {
          const base = { p: a };
          const o = { ...base, q: a + 1 };
          return [o.p, o.q];
        }`,
        [2],
      ],
      [
        `function f(a) {
          const fn = function () { return a; };
          const o = { tag: fn };
          return [o.tag.name, o.tag()];
        }`,
        [7],
      ],
      [
        `function f(a) {
          const o = { __proto__: { inherited: a }, own: a + 1 };
          return [o.inherited, o.own, Object.hasOwn(o, "own")];
        }`,
        [3],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("标量替换仍可消除局部对象并融合为嵌套累加程序", () => {
    const source = `function f(n) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        const obj = { ...{ a: i, b: i + 1 } };
        s += obj.a + obj.b;
      }
      return s;
    }`;
    expect(programOps(source)).toContain("accum-nested-deep");
    for (const n of [0, 1, 5, 13]) expectVMMatchesNative(source, "f", [n]);
  });

  it("常量池扰动、序列化往返与预解码后语义不变", () => {
    const source = `function f(a) {
      const o = { p0: a, p1: a + 1, p2: a + 2, p3: a + 3, p4: a + 4, p5: a + 5 };
      return [o.p0, o.p2, o.p5, Object.keys(o).join(",")];
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("make-object-keys");
    const permuted = permuteConstantPool(module, 11);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    const args = [4];
    expect(executeFunction(predecoded, 0, { args })).toEqual([
      4,
      6,
      9,
      "p0,p1,p2,p3,p4,p5",
    ]);
    expectVMMatchesNative(source, "f", args);
  });
});

describe("常量键值属性写入 SET_PROPERTY_CONST2_LOCAL", () => {
  it("o.a = 常量 融合为 set-property-const-local", () => {
    const source = `function f() {
      const o = {};
      o.a = "x";
      o["b"] = 1;
      o.c = true;
      return o.a + o.b + o.c;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("set-property-const-local");
    expect(collectUsedOpcodes(module).has(OP.SET_PROPERTY_CONST2_LOCAL)).toBe(
      true,
    );
    expect(disassemble(module)).toContain("SET_PROPERTY_CONST2_LOCAL");
    expectVMMatchesNative(source, "f", []);
  });

  it("写入语义与原生一致（访问器 / Proxy / 严格模式 / 原始值 / 空值）", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f() {
          const proto = {
            get x() { return this._x; },
            set x(v) { this._x = String(v) + "!"; },
          };
          const o = Object.create(proto);
          o.x = "hi";
          return [o._x, Object.hasOwn(o, "x")];
        }`,
        [],
      ],
      [
        `function f() {
          const log = [];
          const p = new Proxy({}, {
            set(t, k, val, r) {
              log.push(k + ":" + val + ":" + (r === p));
              t[k] = val;
              return true;
            },
          });
          p.a = "v";
          return log.join(",") + ":" + p.a;
        }`,
        [],
      ],
      [
        `function f() {
          "use strict";
          const o = { get a() { return 1; } };
          try { o.a = "x"; } catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      [
        `function f() {
          const o = { get a() { return 1; } };
          o.a = "x";
          return o.a;
        }`,
        [],
      ],
      [
        `function f() {
          "use strict";
          const o = Object.freeze({ a: 1 });
          try { o.a = "x"; } catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      [
        `function f() {
          const o = Object.freeze({ a: 1 });
          o.a = "x";
          return o.a;
        }`,
        [],
      ],
      [
        `function f() {
          "use strict";
          try { let s = "x"; s.a = "y"; } catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      [
        `function f() {
          let s = "x";
          s.a = "y";
          return String(s);
        }`,
        [],
      ],
      [
        `function f() {
          const o = null;
          try { o.a = "x"; } catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      [
        `function f() {
          const o = undefined;
          try { o.a = "x"; } catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      [
        `function f() {
          const o = {};
          o[0] = null;
          o[1] = undefined;
          o[2] = 1n;
          o[3] = false;
          return [o[0], o[1], String(o[2]), o[3], Object.keys(o).join(",")];
        }`,
        [],
      ],
      [
        `function f() {
          const o = {};
          o["__proto__"] = "not-object";
          return [Object.getPrototypeOf(o) === Object.prototype, o.__proto__ === Object.prototype];
        }`,
        [],
      ],
    ];
    for (const [source, args] of cases) {
      expect(irOps(source)).toContain("set-property-const-local");
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("赋值表达式结果保留原生语义（值槽还有读取时不强行融合）", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(v) {
          const o = {};
          const r = (o.a = "x");
          return [r, o.a, v];
        }`,
        [1],
      ],
      [
        `function f() {
          const o = {};
          return (o.a = "x") + o.a;
        }`,
        [],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("Cell 帧对象槽 TDZ 与类字段常量赋值语义一致", () => {
    const tdzSource = `function f() {
      const keep = () => obj;
      try { obj.kind = "a"; } catch (e) {
        return e.constructor.name + ":" + typeof keep;
      }
      let obj = {};
      return "ok";
    }`;
    expect(irOps(tdzSource)).toContain("set-property-const-local");
    expectVMMatchesNative(tdzSource, "f", []);

    const classSource = `function f(n) {
      class Box {
        constructor() {
          this.kind = "box";
          this.count = 0;
        }
      }
      const b = new Box();
      const d = new (class extends Box { constructor() { super(); this.tag = "d"; } })();
      return [b.kind, b.count, d.tag, n];
    }`;
    const { module } = compile(classSource, {
      functionName: "f",
      sourceType: "script",
    });
    expect(collectUsedOpcodes(module).has(OP.SET_PROPERTY_CONST2_LOCAL)).toBe(
      true,
    );
    expectVMMatchesNative(classSource, "f", [1]);
  });

  it("宽操作数、常量池扰动、序列化往返与预解码后语义不变", () => {
    const decls = Array.from({ length: 260 }, (_, k) => `o.p${k} = ${k};`).join(
      "",
    );
    const source = `function f(v) { const o = {}; ${decls} o.extra = v; return o.p0 + o.p255 + o.p259; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("set-property-const-local");
    expect(module.operandWidth).toBe(2);
    const permuted = permuteConstantPool(module, 19);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    expect(executeFunction(predecoded, 0, { args: [4] })).toBe(0 + 255 + 259);
    expectVMMatchesNative(source, "f", [4]);
  });

  it("常量池扰动与序列化往返保持常量键值写入语义", () => {
    const source = `function f(o) { o.a = "x"; o.b = 2; return o.a + o.b; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("set-property-const-local");
    const permuted = permuteConstantPool(module, 23);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    const obj: Record<string, unknown> = {};
    expect(executeFunction(predecoded, 0, { args: [obj] })).toBe("x2");
    expect(obj).toEqual({ a: "x", b: 2 });
    expectVMMatchesNative(source, "f", [{}]);
  });
});

describe("循环程序嵌套累加 mini 指令", () => {
  it("accum-nested：s += a + i 在数值 / 字符串 / valueOf 下与原生一致", () => {
    const numSource = `function f(n, a) {
      let s = 0;
      for (let i = 0; i < n; i++) { s += a + i; }
      return s;
    }`;
    expect(programOps(numSource)).toContain("accum-nested");
    for (const [n, a] of [
      [0, 3],
      [1, 3],
      [9, -2],
      [5, 2.5],
    ]) {
      expectVMMatchesNative(numSource, "f", [n, a]);
    }

    const strSource = `function f(n, a) {
      let s = "";
      for (let i = 0; i < n; i++) { s += a + i; }
      return s;
    }`;
    expect(programOps(strSource)).toContain("accum-nested");
    for (const [n, a] of [
      [0, "x"],
      [4, "x"],
      [3, 2],
    ]) {
      expectVMMatchesNative(strSource, "f", [n, a]);
    }

    const objectSource = `function f(n, a) {
      let s = 10;
      for (let i = 0; i < n; i++) { s += a + i; }
      return s;
    }`;
    const makeA = (log: string[]) => ({
      valueOf() {
        log.push("a");
        return 2;
      },
    });
    for (const n of [0, 1, 4]) {
      const nativeLog: string[] = [];
      const vmLog: string[] = [];
      const nativeFn = new Function(`${objectSource}\nreturn f;`)() as (
        this: unknown,
        ...args: unknown[]
      ) => unknown;
      const nativeResult = nativeFn(n, makeA(nativeLog));
      const { module } = compile(objectSource, {
        functionName: "f",
        sourceType: "script",
      });
      const vmResult = executeFunction(module, 0, {
        args: [n, makeA(vmLog)],
      });
      expect(vmResult).toBe(nativeResult);
      expect(vmLog).toEqual(nativeLog);
    }
  });

  it("accum-nested：valueOf 抛错时机与运算顺序一致", () => {
    const source = `function f(n, a, s0) {
      let s = s0;
      try {
        for (let i = 0; i < n; i++) { s += a + i; }
      } catch (e) {
        return e.constructor.name + ":" + String(s);
      }
      return "ok:" + String(s);
    }`;
    expect(programOps(source)).toContain("accum-nested");
    const makeThrowing = (log: string[], label: string, failAt: number) => {
      let calls = 0;
      return {
        valueOf() {
          log.push(label);
          calls++;
          if (calls === failAt) throw new RangeError(`${label}-boom`);
          return 2;
        },
      };
    };
    for (const argsFactory of [
      (log: string[]) => [3, makeThrowing(log, "a", 2), 0],
      (log: string[]) => [3, 2, makeThrowing(log, "s", 2)],
    ]) {
      const nativeLog: string[] = [];
      const vmLog: string[] = [];
      const nativeFn = new Function(`${source}\nreturn f;`)() as (
        ...a: unknown[]
      ) => unknown;
      const nativeResult = nativeFn(...argsFactory(nativeLog));
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      const vmResult = executeFunction(module, 0, {
        args: argsFactory(vmLog),
      });
      expect(vmResult).toBe(nativeResult);
      expect(vmLog).toEqual(nativeLog);
    }
  });

  it("accum-nested-const：s = s + (i + 1) 与位运算嵌套形状", () => {
    const numSource = `function f(n) {
      let s = 0;
      for (let i = 0; i < n; i++) { s = s + (i + 1); }
      return s;
    }`;
    expect(programOps(numSource)).toContain("accum-nested-const");
    for (const n of [0, 1, 7, 25]) expectVMMatchesNative(numSource, "f", [n]);

    const strSource = `function f(n) {
      let s = "";
      for (let i = 0; i < n; i++) { s = s + (i + 1); }
      return s;
    }`;
    expect(programOps(strSource)).toContain("accum-nested-const");
    for (const n of [0, 1, 5]) expectVMMatchesNative(strSource, "f", [n]);

    const bitSource = `function f(n) {
      let r = 3;
      for (let i = 0; i < n; i++) { r = r ^ (i & 3); }
      return r;
    }`;
    expect(programOps(bitSource)).toContain("accum-nested-const");
    for (const n of [0, 1, 5, 17]) expectVMMatchesNative(bitSource, "f", [n]);
  });

  it("accum-nested3 与数组展开栈累加：标量累加与三层字符串拼接顺序", () => {
    const spreadSource = `function f(n) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        const arr = [...[i, i + 1, i + 2]];
        s += arr[0] + arr[1] + arr[2];
      }
      return s;
    }`;
    expect(programOps(spreadSource)).toContain("accum-nested3");
    for (const n of [0, 1, 4, 11]) {
      expectVMMatchesNative(spreadSource, "f", [n]);
    }

    const strSource = `function f(n, a, b, c) {
      let s = "";
      for (let i = 0; i < n; i++) { s += a + b + c; }
      return s;
    }`;
    expect(programOps(strSource)).toContain("accum-nested3");
    for (const args of [
      [0, 1, 2, 3],
      [3, "a", "b", "c"],
      [2, 1, 2, 3],
    ]) {
      expectVMMatchesNative(strSource, "f", args);
    }
  });

  it("assign / binary-local / binary-const-local 的形状与语义", () => {
    const assignSource = `function f(n, a, b, c) {
      let s = 0;
      for (let i = 0; i < n; i++) { s = a + b + c; }
      return s;
    }`;
    expect(programOps(assignSource)).toContain("assign");
    for (const args of [
      [0, 1, 2, 3],
      [4, 1, 2, 3],
      [2, "a", "b", "c"],
    ]) {
      expectVMMatchesNative(assignSource, "f", args);
    }

    const binaryLocalSources: Array<[string, unknown[][]]> = [
      [
        `function f(n, a) {
          let s = 0;
          for (let i = 0; i < n; i++) { s = a & i; }
          return s;
        }`,
        [
          [0, 7],
          [1, 7],
          [6, -3],
          [5, 2.5],
        ],
      ],
      [
        `function f(n, a) {
          let s = 0;
          for (let i = 0; i < n; i++) { s = a < i; }
          return s;
        }`,
        [
          [0, 7],
          [1, 0],
          [6, 3],
        ],
      ],
    ];
    for (const [source, argsList] of binaryLocalSources) {
      expect(programOps(source)).toContain("binary-local");
      for (const args of argsList) expectVMMatchesNative(source, "f", args);
    }

    const binaryConstSources: Array<[string, unknown[][]]> = [
      [
        `function f(n) {
          let s = 0;
          for (let i = 0; i < n; i++) { s = i + 1; }
          return s;
        }`,
        [[0], [1], [8]],
      ],
      [
        `function f(n) {
          let s = 0;
          for (let i = 0; i < n; i++) { s = i * 2; }
          return s;
        }`,
        [[0], [1], [6]],
      ],
      [
        `function f(n) {
          let s = 0;
          for (let i = 0; i < n; i++) { s = i + "x"; }
          return s;
        }`,
        [[0], [1], [4]],
      ],
    ];
    for (const [source, argsList] of binaryConstSources) {
      expect(programOps(source)).toContain("binary-const-local");
      for (const args of argsList) expectVMMatchesNative(source, "f", args);
    }
  });

  it("Cell 帧闭包捕获、const 写保护与 TDZ 语义一致", () => {
    const cellNested = `function f(n, a) {
      let s = 0;
      const read = () => s;
      for (let i = 0; i < n; i++) { s += a + i; }
      return read();
    }`;
    expect(programOps(cellNested)).toContain("accum-nested");
    for (const args of [
      [0, 2],
      [5, 3],
      [4, "x"],
    ]) {
      expectVMMatchesNative(cellNested, "f", args);
    }

    const cellCell = `function f(n, a) {
      let s = 0;
      const read = () => a;
      for (let i = 0; i < n; i++) { s = a & i; }
      return read() + ":" + s;
    }`;
    expect(programOps(cellCell)).toContain("binary-local");
    expectVMMatchesNative(cellCell, "f", [5, 7]);

    const constSource = `function f(n) {
      const s = 0;
      try {
        for (let i = 0; i < n; i++) { s = s + (i + 1); }
      } catch (e) {
        return e.constructor.name;
      }
      return "ok";
    }`;
    expect(programOps(constSource)).toContain("accum-nested-const");
    for (const n of [0, 1, 4]) expectVMMatchesNative(constSource, "f", [n]);

    const tdzSource = `function f(n) {
      const keep = () => s;
      try {
        for (let i = 0; i < n; i++) { s = s + (i + 1); }
      } catch (e) {
        return e.constructor.name + ":" + typeof keep;
      }
      let s = 0;
      return "ok";
    }`;
    expect(programOps(tdzSource)).toContain("accum-nested-const");
    for (const n of [0, 3]) expectVMMatchesNative(tdzSource, "f", [n]);
  });

  it("常量池扰动、序列化往返与预解码后语义不变", () => {
    const sources: Array<[string, unknown[]]> = [
      [
        `function f(n) {
          let s = 0;
          for (let i = 0; i < n; i++) { s += i + (i + 1); }
          return s;
        }`,
        [13],
      ],
      [
        `function f(n) {
          let s = 0;
          for (let i = 0; i < n; i++) {
            const arr = [...[i, i + 1, i + 2]];
            s += arr[0] + arr[1] + arr[2];
          }
          return s;
        }`,
        [9],
      ],
    ];
    for (const [source, args] of sources) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      const permuted = permuteConstantPool(module, 29);
      const decoded = decode(serialize(permuted));
      validateModule(decoded);
      const predecoded = predecodeModule(decoded);
      validateModule(predecoded);
      const nativeFn = new Function(`${source}\nreturn f;`)() as (
        ...a: unknown[]
      ) => unknown;
      expect(executeFunction(predecoded, 0, { args })).toBe(nativeFn(...args));
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("非法操作数顺序仍按原生抛错", () => {
    // BigInt 与 Number 混合运算在累加中抛 TypeError。
    expectVMThrows(
      `function f(n) {
        let s = 0n;
        for (let i = 0; i < n; i++) { s = s + (i + 1); }
        return s;
      }`,
      "f",
      "TypeError",
      [3],
    );
    // 字符串 + BigInt 同样抛错。
    expectVMThrows(
      `function f(n) {
        let s = "";
        for (let i = 0; i < n; i++) { s += 1n + i; }
        return s;
      }`,
      "f",
      "TypeError",
      [2],
    );
  });
});
