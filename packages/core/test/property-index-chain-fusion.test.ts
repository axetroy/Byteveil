/**
 * 属性 / 索引链超级指令与分支融合的差分回归测试。
 *
 * 覆盖：
 * - `block.effects[i]` / `block.next[i]` → `GET_PROPERTY_LOCAL_CONST_INDEX`
 * - `get().a[i]` / `this.arr[i]` → `GET_PROPERTY_CONST_INDEX`
 * - `m[i][j]` → `GET_PROPERTY_LOCAL_DYNAMIC_INDEX`
 * - `a[b[i]]` → `GET_PROPERTY_LOCAL_INDEX_CHAIN`
 * - `s += o.x` / `o.arr[i]` / `m[i][j]` → `*_ACCUMULATE_LOCAL_PROP*`（含值位置 `_PUSH`）
 * - `i < block.effects.length`（含回边自增）→ `*_CMP_*_LOCAL_PROP_CHAIN(_SHORT)`
 * - `depths[target] === undefined` / `!== depth` → 动态键比较分支
 *
 * 同时验证求值顺序（getter 改写局部变量时的快照语义）、TDZ、const 写保护、
 * 私有键、平坦帧、常量池扰动、宽操作数与序列化预解码往返。
 */
import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import {
  collectUsedOpcodes,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

function usedOpcode(source: string, name = "f"): Set<number> {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  return collectUsedOpcodes(module);
}

describe("属性 / 索引链读取融合", () => {
  it("属性索引链读取融合为单条指令并保持语义", () => {
    const source = `function f(m, i, j, a, b, block, k) {
      return [m[i][j], a[b[i]], block.effects[k]];
    }`;
    const ops = usedOpcode(source);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_CONST_INDEX)).toBe(true);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_DYNAMIC_INDEX)).toBe(true);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_INDEX_CHAIN)).toBe(true);
    for (const args of [
      [
        [
          [1, 2],
          [3, 4],
        ],
        1,
        0,
        [1, 2],
        [1, 0],
        { effects: [10, 20, 30] },
        2,
      ],
      [[{ a: 7 }], 0, 0, [0], [0], { effects: [9] }, 0],
      [[[1], [2]], 0, 0, ["k"], [0], { effects: [] }, 1],
      [[[1n]], 0, 0, [1n], [0], { effects: [2n] }, 0],
    ]) {
      expectVMMatchesNative(source, "f", args);
    }

    // 栈顶接收者形态：`get().arr[i]`。原生 `GET_PROPERTY_CONST_INDEX`
    // 只有在接收者来自栈顶表达式（而不是槽位）时生成。
    const stackSource = `function f(o, i) {
      return o.get().arr[i];
    }`;
    const stackOps = usedOpcode(stackSource);
    expect(stackOps.has(OP.GET_PROPERTY_CONST_INDEX)).toBe(true);
    expectVMMatchesNative(stackSource, "f", [
      { get: () => ({ arr: [4, 5] }) },
      1,
    ]);
  });

  it("属性索引链读取的 getter 调用顺序与异常传播与原生一致", () => {
    const source = `function f(m, i) {
      const log = [];
      const leaf = {
        get x() { log.push("x"); return 4; },
      };
      const arr = [leaf];
      const box = {
        get arr() { log.push("arr"); return arr; },
      };
      const r1 = box.arr[0].x;
      const errs = [];
      try {
        m[i][0];
      } catch (e) {
        errs.push(e.constructor.name);
      }
      const thrower = {
        get arr() {
          log.push("throw");
          throw new RangeError("boom");
        },
      };
      try {
        thrower.arr[0];
      } catch (e) {
        errs.push(e instanceof RangeError ? "RangeError" : "other");
      }
      const keyObj = {
        toString() {
          log.push("key");
          return "arr";
        },
      };
      return [r1, log.join(""), errs.join(","), box[keyObj][0].x].join("|");
    }`;
    for (const m of [[], null, undefined, [null], [{}]]) {
      expectVMMatchesNative(source, "f", [m, 0]);
    }
    expectVMThrows(
      `function f(m, i, j) { return m[i][j]; }`,
      "f",
      "TypeError",
      [null, 0, 0],
    );
    expectVMThrows(
      `function f(m, i, j) { return m[i][j]; }`,
      "f",
      "TypeError",
      [[null], 0, 0],
    );
    expectVMThrows(
      `function f(a, b, i) { return a[b[i]]; }`,
      "f",
      "TypeError",
      [null, [0], 0],
    );
  });

  it("属性索引链读取保持 TDZ 检查", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(i, j) {
          try { return m[i][j]; } catch (e) { return e.constructor.name; }
          let m = [[1]];
        }`,
        [0, 0],
      ],
      [
        `function f(a, i) {
          const keep = () => b;
          try { return a[b[i]]; } catch (e) {
            return e.constructor.name + ":" + typeof keep;
          }
          let b = [0];
        }`,
        [[1], 0],
      ],
      [
        `function f(i) {
          const keep = () => block;
          try { return block.arr[i]; } catch (e) {
            return e.constructor.name + ":" + typeof keep;
          }
          let block = { arr: [1] };
        }`,
        [0],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("私有 mangled 键属性索引链读取与累加仍走品牌校验", () => {
    const readSource = `function f(o, k, j) {
      return [o["__bvPkv"][j], o[k][j]];
    }`;
    const ops = usedOpcode(readSource);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_CONST_INDEX)).toBe(true);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_DYNAMIC_INDEX)).toBe(true);
    expectVMMatchesNative(readSource, "f", [
      { __bvPkv: [10, 20] },
      "__bvPkv",
      1,
    ]);
    expectVMThrows(readSource, "f", "TypeError", [{}, "__bvPkv", 0]);

    const accumSource = `function f(o, side) {
      let s = 0;
      for (let k = 0; k < o["__bvPlist"].length; k++) {
        side(k);
        s += o["__bvPlist"][k];
      }
      return s;
    }`;
    const accumOps = usedOpcode(accumSource);
    expect(
      accumOps.has(OP.CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT) ||
        accumOps.has(OP.CMP_LESS_THAN_LOCAL_PROP_CHAIN),
    ).toBe(true);
    expect(accumOps.has(OP.ADD_ACCUMULATE_LOCAL_PROP_INDEX)).toBe(true);
    expectVMMatchesNative(accumSource, "f", [
      { __bvPlist: [1, 2, 3] },
      () => {},
    ]);
    expectVMThrows(accumSource, "f", "TypeError", [{}, () => {}]);
  });

  it("属性索引链读取常量池扰动与序列化预解码往返", () => {
    const source = `function f(m, i, j, block, k) {
      return [m[i][j], block.effects[k], block.next[k]].join(",");
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = collectUsedOpcodes(module);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_DYNAMIC_INDEX)).toBe(true);
    expect(ops.has(OP.GET_PROPERTY_LOCAL_CONST_INDEX)).toBe(true);
    const permuted = permuteConstantPool(module, 23);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    const args = [
      [
        [1, 2],
        [3, 4],
      ],
      1,
      0,
      { effects: [5], next: [6] },
      0,
    ];
    const nativeFn = new Function(`${source}\nreturn f;`)() as (
      ...a: unknown[]
    ) => unknown;
    const expected = nativeFn(...args);
    expect(executeFunction(decoded, 0, { args })).toEqual(expected);
    expect(executeFunction(predecoded, 0, { args })).toEqual(expected);
    expectVMMatchesNative(source, "f", args);
  });
});

describe("属性累加融合", () => {
  it("属性累加融合成超级指令并覆盖语句 / 值位置", () => {
    const source = `function f(o, arr, m, i, j, side) {
      let s = 0;
      let t = 0;
      for (let k = 0; k < 3; k++) {
        side(k);
        s += o.x;
        t = (s += arr.last);
        s -= o.x;
        s -= o.arr[i];
        s *= m[i][j];
        s /= o.div;
        s %= o.mod;
      }
      return [s, t].join(",");
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = collectUsedOpcodes(module);
    expect(ops.has(OP.ADD_ACCUMULATE_LOCAL_PROP)).toBe(true);
    expect(ops.has(OP.ADD_ACCUMULATE_LOCAL_PROP_PUSH)).toBe(true);
    expect(ops.has(OP.SUB_ACCUMULATE_LOCAL_PROP)).toBe(true);
    expect(ops.has(OP.SUB_ACCUMULATE_LOCAL_PROP_INDEX)).toBe(true);
    expect(
      ops.has(OP.MUL_ACCUMULATE_LOCAL_DOUBLE_INDEX) ||
        ops.has(OP.MUL_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH),
    ).toBe(true);
    expect(ops.has(OP.DIV_ACCUMULATE_LOCAL_PROP)).toBe(true);
    expect(ops.has(OP.MOD_ACCUMULATE_LOCAL_PROP)).toBe(true);
    const makeArgs = (): unknown[] => [
      { x: 3, arr: [2, 4, 6], div: 2, mod: 1000 },
      { last: 1 },
      [
        [5, 6],
        [7, 8],
      ],
      1,
      1,
      () => {},
    ];
    expectVMMatchesNative(source, "f", makeArgs());
    expectVMMatchesNative(
      `function f(o, side) {
        let s = 0;
        for (let k = 0; k < 3; k++) {
          side(k);
          s += o.x;
        }
        return s;
      }`,
      "f",
      [{ x: "a" }, () => {}],
    );
    expectVMMatchesNative(
      `function f(o, side) {
        let s = 1n;
        for (let k = 0; k < 3; k++) {
          side(k);
          s += o.x;
        }
        return String(s);
      }`,
      "f",
      [{ x: 2n }, () => {}],
    );
  });

  it("属性累加的 getter / valueOf 顺序与写保护与原生一致", () => {
    const cases: [string, unknown[]][] = [
      [
        // getter 改写目标变量：算术使用读取时的旧值。
        `function f(side) {
          let s = 10;
          const log = [];
          const target = {
            get x() { log.push("get"); s = 100; return 2; },
          };
          for (let k = 0; k < 1; k++) {
            side(k);
            s += target.x;
          }
          return s + ":" + log.join(",");
        }`,
        [() => {}],
      ],
      [
        // getter 改写索引变量：索引在属性读取之后重新读取。
        `function f(side) {
          let i = 0;
          const log = [];
          const holder = {
            get arr() { log.push("arr"); i = 1; return [7, 8]; },
          };
          let s = 0;
          for (let k = 0; k < 1; k++) {
            side(k);
            s += holder.arr[i];
          }
          return [s, i, log.join("")].join(":");
        }`,
        [() => {}],
      ],
      [
        // valueOf 抛错时不写回。
        `function f(side) {
          let s = 1;
          const rhs = {
            get x() {
              return { valueOf() { throw new RangeError("boom"); } };
            },
          };
          try {
            for (let k = 0; k < 1; k++) {
              side(k);
              s += rhs.x;
            }
          } catch (e) {
            return [s, e instanceof RangeError].join(":");
          }
        }`,
        [() => {}],
      ],
      [
        // const 目标写保护。
        `function f(o, side) {
          const s = 1;
          try {
            for (let k = 0; k < 1; k++) {
              side(k);
              s += o.x;
            }
          } catch (e) {
            return e.constructor.name;
          }
        }`,
        [{ x: 2 }, () => {}],
      ],
      [
        // null / undefined 基对象。
        `function f(o, side) {
          let s = 1;
          try {
            for (let k = 0; k < 1; k++) {
              side(k);
              s += o.x;
            }
          } catch (e) {
            return e.constructor.name;
          }
        }`,
        [null, () => {}],
      ],
      [
        // 多级链中 getter 抛错。
        `function f(side) {
          let s = 1;
          const m = [{ get a() { throw new RangeError("x"); } }];
          try {
            for (let k = 0; k < 1; k++) {
              side(k);
              s += m[0].a;
            }
          } catch (e) {
            return s + ":" + (e instanceof RangeError);
          }
        }`,
        [() => {}],
      ],
      [
        // 私有 mangled 键累加仍走品牌校验。
        `function f(o, side) {
          let s = 0;
          for (let k = 0; k < 1; k++) {
            side(k);
            s += o["__bvPval"];
          }
          return s;
        }`,
        [{ __bvPval: 3 }, () => {}],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("属性累加保持 TDZ 检查与平坦帧语义", () => {
    const tdzCases: [string, unknown[]][] = [
      [
        `function f(o, side) {
          const keep = () => s;
          try {
            for (let k = 0; k < 1; k++) {
              side(k);
              s += o.x;
            }
          } catch (e) {
            return e.constructor.name + ":" + typeof keep;
          }
          let s = 0;
        }`,
        [{ x: 1 }, () => {}],
      ],
      [
        `function f(o, side) {
          const keep = () => o;
          try {
            for (let k = 0; k < 1; k++) {
              side(k);
              s += o.x;
            }
          } catch (e) {
            return e.constructor.name + ":" + typeof keep;
          }
          let s = 0;
        }`,
        [{ x: 1 }, () => {}],
      ],
    ];
    for (const [source, args] of tdzCases) {
      expectVMMatchesNative(source, "f", args);
    }
    const flatSource = `function f(o, m, i, j) {
      var s = 0;
      var t = 0;
      for (var k = 0; k < 2; k++) {
        s += o.x;
        t = (s += m[i][j]);
      }
      return [s, t];
    }`;
    const { module } = compile(flatSource, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions[0]!.flags & 1024).toBe(1024);
    expect(collectUsedOpcodes(module).has(OP.ADD_ACCUMULATE_LOCAL_PROP)).toBe(
      true,
    );
    expectVMMatchesNative(flatSource, "f", [{ x: 2 }, [[4]], 0, 0]);
  });
});

describe("属性链条件比较与回边融合", () => {
  it("对象字段数组长度循环条件与回边融合成超级指令", () => {
    const source = `function f(block, side) {
      let s = 0;
      for (let i = 0; i < block.effects.length; i++) {
        side(i);
        s += block.effects[i];
      }
      for (let i = 0; i <= block.next.length; i++) {
        side(i);
        s += i;
      }
      return s;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = collectUsedOpcodes(module);
    expect(ops.has(OP.CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT)).toBe(true);
    expect(ops.has(OP.CMP_LESS_EQUAL_LOCAL_PROP_CHAIN_SHORT)).toBe(true);
    expect(ops.has(OP.INC_CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT)).toBe(true);
    expect(ops.has(OP.INC_CMP_LESS_EQUAL_LOCAL_PROP_CHAIN_SHORT)).toBe(true);
    for (const block of [
      { effects: [1, 2, 3], next: [4, 5] },
      { effects: [], next: [] },
      { effects: [{ valueOf: () => 2 }, "x"], next: [1] },
    ]) {
      expectVMMatchesNative(source, "f", [block, () => {}]);
    }
    expectVMThrows(
      `function f(block, side) {
        for (let i = 0; i < block.effects.length; i++) side(i);
      }`,
      "f",
      "TypeError",
      [null, () => {}],
    );
  });

  it("链式条件比较保持求值顺序与快照语义", () => {
    const whileSource = `function f() {
      const log = [];
      let i = 0;
      const holder = {
        get effects() {
          log.push("get");
          i = 10;
          return [1, 2, 3];
        },
      };
      let guard = 0;
      const snapshots = [];
      while (guard < 2 && i < holder.effects.length) {
        snapshots.push(i);
        guard++;
        i++;
      }
      return [snapshots.join(","), i, log.join(",")].join("|");
    }`;
    expectVMMatchesNative(whileSource, "f", []);

    const forSource = `function f(block, side) {
      let s = 0;
      for (let i = 0; i < block.effects.length; i++) {
        side(i);
        s += i;
      }
      return s;
    }`;
    for (const effects of [[1, 1, 1], [], ["2", "3"]]) {
      expectVMMatchesNative(forSource, "f", [{ effects }, () => {}]);
    }
  });

  it("动态键比较分支融合与原生一致", () => {
    const source = `function f(depths, target, depth) {
      const log = [];
      if (depths[target] === undefined) {
        log.push("missing");
      } else if (depths[target] !== depth) {
        log.push("mismatch");
      } else {
        log.push("ok");
      }
      return log.join(",");
    }`;
    const ops = usedOpcode(source);
    expect(ops.has(OP.CMP_STRICT_EQUAL_UNDEFINED_LOCAL_DYNAMIC_SHORT)).toBe(
      true,
    );
    expect(ops.has(OP.CMP_STRICT_NOT_EQUAL_LOCAL_DYNAMIC_LOCAL_SHORT)).toBe(
      true,
    );
    const inputs: [Record<string, unknown>, string, number][] = [
      [{}, "a", 1],
      [{ a: 2 }, "a", 1],
      [{ a: 2 }, "a", 2],
      [Object.create({ a: 1 }), "a", 1],
      [{ a: undefined }, "a", 1],
    ];
    for (const [depths, target, depth] of inputs) {
      expectVMMatchesNative(source, "f", [depths, target, depth]);
    }
    // Proxy 观察读取次数与顺序。
    const proxySource = `function f(depths, target, depth) {
      const log = [];
      const p = new Proxy(depths, {
        get(t, k, r) {
          log.push("get:" + String(k));
          return Reflect.get(t, k, r);
        },
      });
      const r1 = p[target] === undefined;
      const r2 = p[target] !== depth;
      return [r1, r2, log.join(",")].join("|");
    }`;
    expectVMMatchesNative(proxySource, "f", [{ a: 1 }, "a", 2]);
    // getter 抛错时不读取右侧局部槽位且异常原样传播。
    const getterSource = `function f(depths, target, side) {
      const holder = {
        get a() {
          side();
          throw new RangeError("x");
        },
      };
      try {
        holder[target] !== 1;
      } catch (e) {
        return e instanceof RangeError;
      }
      return false;
    }`;
    expectVMMatchesNative(getterSource, "f", [{}, "a", () => {}]);
    expectVMThrows(
      `function f(depths, target) {
        if (depths[target] === undefined) return 1;
        return 0;
      }`,
      "f",
      "TypeError",
      [null, "a"],
    );
  });

  it("动态键比较保持 TDZ 与宽操作数 / 预解码往返", () => {
    const tdz = `function f(depths, depth) {
      const keep = () => target;
      try {
        if (depths[target] !== depth) return 1;
        return 0;
      } catch (e) {
        return e.constructor.name + ":" + typeof keep;
      }
      let target = "a";
    }`;
    expectVMMatchesNative(tdz, "f", [{}, 1]);

    const declarations = Array.from(
      { length: 260 },
      (_, i) => `let v${i} = ${i};`,
    ).join("\n");
    const source = `function f(block, m, i, j, depths, target, depth, side) {
      ${declarations}
      let s = 0;
      for (let k = 0; k < block.effects.length; k++) {
        side(k);
        s += block.effects[k] * 2;
        s += m[i][j] * 2;
        s += v259;
      }
      if (depths[target] === undefined) s += 1;
      if (depths[target] !== depth) s += 2;
      return s;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.operandWidth).toBe(2);
    const ops = collectUsedOpcodes(module);
    expect(ops.has(OP.GET_PROPERTY_CONST_INDEX)).toBe(true);
    expect(
      ops.has(OP.CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT) ||
        ops.has(OP.CMP_LESS_THAN_LOCAL_PROP_CHAIN),
    ).toBe(true);
    expect(
      ops.has(OP.CMP_STRICT_EQUAL_UNDEFINED_LOCAL_DYNAMIC_SHORT) ||
        ops.has(OP.CMP_STRICT_EQUAL_UNDEFINED_LOCAL_DYNAMIC),
    ).toBe(true);
    expect(
      ops.has(OP.CMP_STRICT_NOT_EQUAL_LOCAL_DYNAMIC_LOCAL_SHORT) ||
        ops.has(OP.CMP_STRICT_NOT_EQUAL_LOCAL_DYNAMIC_LOCAL),
    ).toBe(true);
    const decoded = decode(serialize(module));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    const args = [
      { effects: [1, 2] },
      [[3, 4]],
      0,
      1,
      { a: 5 },
      "a",
      6,
      () => {},
    ];
    const nativeFn = new Function(`${source}\nreturn f;`)() as (
      ...a: unknown[]
    ) => unknown;
    const expected = nativeFn(...args);
    expect(executeFunction(decoded, 0, { args })).toEqual(expected);
    expect(executeFunction(predecoded, 0, { args })).toEqual(expected);
  });
});
