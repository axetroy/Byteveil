import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";

import { expectVM, expectVMMatchesNative, expectVMThrows } from "./helpers.js";

describe("空值合并快速路径与 LICM", () => {
  it("参数/字面量空值合并保持各种取值语义", () => {
    const src = `function f(a, b) { return a ?? b; }`;
    expectVM(src, "f", 5, [null, 5]);
    expectVM(src, "f", 7, [undefined, 7]);
    expectVM(src, "f", 0, [0, 5]);
    expectVM(src, "f", false, [false, 5]);
    expectVM(src, "f", "", ["", 5]);
    expectVMMatchesNative(src, "f", [null, null]);
  });

  it("右侧有副作用时仍短路求值", () => {
    const src = `
      function f(a) {
        let x = 0;
        const r = a ?? (x = 1);
        return [r, x];
      }`;
    expectVM(src, "f", [0, 0], [0]);
    expectVM(src, "f", [1, 1], [null]);
    expectVM(src, "f", [1, 1], [undefined]);
  });

  it("右侧是未初始化 let 时保持按需读取", () => {
    const src = `
      function f(a) {
        const r = a ?? later;
        let later = 1;
        return r;
      }`;
    expectVMMatchesNative(src, "f", [0]);
    expectVMThrows(src, "f", "ReferenceError", [null]);
  });

  it("循环不变的空值合并被提升到循环前", () => {
    const src = `
      function f(a, b, n) {
        let s = 0;
        for (let i = 0; i < n; i++) {
          s += (a ?? b);
        }
        return s;
      }`;
    const { ir } = compile(src, { functionName: "f", sourceType: "script" });
    const entry = ir.blocks.find((block) => block.id === ir.entry)!;
    expect(entry.instructions.some((ins) => ins.op === "nullish-select")).toBe(
      true,
    );
    expectVMMatchesNative(src, "f", [null, 3, 4]);
    expectVMMatchesNative(src, "f", [0, 3, 4]);
    expectVMMatchesNative(src, "f", [undefined, 5, 5]);
  });

  it("循环不变的 typeof、逻辑非与严格相等被提升", () => {
    const src = `
      function f(a, b, n) {
        let s = 0;
        for (let i = 0; i < n; i++) {
          if (typeof a === "number" && a === b) s += i;
          if (!b) s += 1;
        }
        return s;
      }`;
    const { ir } = compile(src, { functionName: "f", sourceType: "script" });
    const entry = ir.blocks.find((block) => block.id === ir.entry)!;
    expect(entry.instructions.some((ins) => ins.op === "unary")).toBe(true);
    expect(
      entry.instructions.some(
        (ins) => ins.op === "binary" && ins.operator === "===",
      ),
    ).toBe(true);
    expectVMMatchesNative(src, "f", [1, 1, 5]);
    expectVMMatchesNative(src, "f", [1, 2, 5]);
    expectVMMatchesNative(src, "f", ["1", 0, 5]);
  });

  it("循环内改写参数、break/continue 与循环后读取均正确", () => {
    const writeInside = `
      function f(a, b, n) {
        let s = 0;
        for (let i = 0; i < n; i++) {
          if (i === 1) a = 5;
          s += (a ?? b);
        }
        return s;
      }`;
    expectVMMatchesNative(writeInside, "f", [null, 3, 4]);

    const headerWrite = `
      function f(a, b, n) {
        let s = 0;
        for (let i = 0; i < n && (a = i) < n; i++) {
          s += (a ?? b);
        }
        return s;
      }`;
    expectVMMatchesNative(headerWrite, "f", [null, 3, 4]);

    const controlFlow = `
      function f(a, b, n, c) {
        let s = 0;
        for (let i = 0; i < n; i++) {
          if (i === c) continue;
          if (i === c + 2) break;
          s += (a ?? b);
        }
        return s + (a ?? b);
      }`;
    expectVMMatchesNative(controlFlow, "f", [null, 3, 8, 2]);
  });

  it("映射 arguments 会改写形参时不提升", () => {
    const src = `
      function f(a, b, n) {
        let s = 0;
        for (let i = 0; i < n; i++) {
          arguments[0] = (i % 2 === 0) ? null : 5;
          s += (a ?? b);
        }
        return s;
      }`;
    expectVMMatchesNative(src, "f", [1, 10, 4]);
  });

  it("闭包捕获并改写形参时不提升", () => {
    const src = `
      function f(a, b, n) {
        let s = 0;
        function reset() { a = null; }
        for (let i = 0; i < n; i++) {
          if (i === 1) reset();
          s += (a ?? b);
        }
        return s;
      }`;
    expectVMMatchesNative(src, "f", [1, 10, 4]);
  });
});

describe("位运算常量融合指令", () => {
  it("六种位运算与负数/普通值语义一致", () => {
    const src = `
      function f(x) {
        return [x & 6, x | 8, x ^ 15, x << 2, x >> 1, x >>> 2];
      }`;
    expectVMMatchesNative(src, "f", [13]);
    expectVMMatchesNative(src, "f", [-9]);
    expectVMMatchesNative(src, "f", ["5"]);
    expectVMMatchesNative(src, "f", [true]);
  });

  it("BigInt 常量与值语义一致，混合类型保持 TypeError", () => {
    const big = `function f(x) { return [x & 3n, x | 8n, x ^ 15n, x << 2n, x >> 1n]; }`;
    expectVMMatchesNative(big, "f", [13n]);
    const mixed = `function f(x) { return x & 3; }`;
    expectVMThrows(mixed, "f", "TypeError", [5n]);
    const unsigned = `function f(x) { return x >>> 0n; }`;
    expectVMThrows(unsigned, "f", "TypeError", [1n]);
  });

  it("左侧对象转换只执行一次", () => {
    const src = `
      function f() {
        let calls = 0;
        const obj = { valueOf() { calls++; return 7; } };
        const r = obj & 3;
        return [r, calls];
      }`;
    expectVM(src, "f", [3, 1]);
  });
});

describe("声明初始化融合指令", () => {
  it("普通初始化与循环内重新初始化语义一致", () => {
    const src = `
      function f(n) {
        let x = n;
        const y = 2;
        let z = x;
        let u;
        let s = 0;
        for (let i = 0; i < 3; i++) {
          let a = i;
          let b;
          let c = a;
          s += c + (b === undefined ? 1 : 0);
        }
        return [x, y, z, u, s];
      }`;
    expectVMMatchesNative(src, "f", [5]);
  });

  it("初始化源处于 TDZ 时仍抛 ReferenceError", () => {
    expectVMThrows(
      `function f() { let a = b; let b = 1; return a; }`,
      "f",
      "ReferenceError",
    );
  });
});

describe("set-function-name-key / copy-data-to / 数组展开新指令", () => {
  it("计算键推导方法名与访问器名（含 Symbol 描述）", () => {
    const src = `
      function f() {
        const k = "a";
        const o = {
          [k]: function () {},
          get [k + "g"]() {},
          set [k + "s"](v) {}
        };
        const dg = Object.getOwnPropertyDescriptor(o, "ag");
        const ds = Object.getOwnPropertyDescriptor(o, "as");
        const sym = Symbol("xy");
        const o2 = { [sym]: () => {} };
        const o3 = { [Symbol()]: () => {} };
        return [
          o.a.name,
          dg.get.name,
          ds.set.name,
          o2[sym].name,
          o3[Object.getOwnPropertySymbols(o3)[0]].name
        ];
      }`;
    expectVM(src, "f", ["a", "get ag", "set as", "[xy]", ""]);
    expectVMMatchesNative(src);
  });

  it("计算键只做一次 ToPropertyKey 转换", () => {
    const src = `
      function f() {
        let calls = 0;
        const key = { [Symbol.toPrimitive]() { calls++; return "p"; } };
        const o = { [key]: function () {} };
        return [o.p.name, calls];
      }`;
    expectVM(src, "f", ["p", 1]);
  });

  it("对象展开按 CopyDataProperties 复制可枚举字符串与 Symbol 键", () => {
    const src = `
      function f() {
        const sym = Symbol("s");
        let gets = 0;
        const src = {
          get a() { gets++; return 1; },
          b: 2,
          [sym]: 3
        };
        Object.defineProperty(src, "hidden", { value: 4, enumerable: false });
        const r = { ...src, c: 5 };
        return [
          r.a,
          r.b,
          r[sym],
          r.c,
          gets,
          Object.prototype.hasOwnProperty.call(r, "hidden"),
          Object.getPrototypeOf(r) === Object.prototype
        ];
      }`;
    expectVMMatchesNative(src, "f", []);
  });

  it("对象字面量展开扁平化与重复键语义一致", () => {
    const src = `
      function f() {
        const r = { a: 1, ...{ a: 2, b: 3 }, c: 4 };
        return [r.a, r.b, r.c, Object.keys(r).join(",")];
      }`;
    expectVM(src, "f", [2, 3, 4, "a,b,c"]);
    const proto = `
      function f() {
        const src = { ["__proto__"]: { x: 1 } };
        const r = { ...src };
        return [
          Object.getPrototypeOf(r) === Object.prototype,
          Object.prototype.hasOwnProperty.call(r, "__proto__"),
          r.__proto__.x
        ];
      }`;
    expectVMMatchesNative(proto, "f", []);
  });

  it("数组展开写入绕过 Array.prototype 数字 setter", () => {
    const src = `
      function f(arr) {
        Object.defineProperty(Array.prototype, "0", {
          configurable: true,
          get() { return 99; },
          set() { throw new Error("setter"); }
        });
        try {
          const a = [...arr, 7];
          return [a.length, a[0], a[1], a[2]];
        } finally {
          delete Array.prototype[0];
        }
      }`;
    expectVMMatchesNative(src, "f", [[1, 2]]);
  });

  it("数组展开只读取一次迭代器 next 并完成 finalize", () => {
    const src = `
      function f() {
        let reads = 0;
        let steps = 0;
        const iterable = {
          [Symbol.iterator]() {
            return {
              get next() {
                reads++;
                return function () {
                  steps++;
                  return steps <= 3
                    ? { done: false, value: steps * 2 }
                    : { done: true };
                };
              }
            };
          }
        };
        const a = [...iterable];
        const b = [...[1, 2], 3];
        return [
          a.join(","),
          reads,
          steps,
          Array.isArray(b),
          Object.getPrototypeOf(b) === Array.prototype,
          b.join("-")
        ];
      }`;
    expectVM(src, "f", ["2,4,6", 1, 4, true, true, "1-2-3"]);
  });

  it("迭代结果非对象抛 TypeError，done 为真时不读取 value", () => {
    const bad = `
      function f() {
        const iterable = {
          [Symbol.iterator]() {
            return { next() { return 1; } };
          }
        };
        return [...iterable];
      }`;
    expectVMThrows(bad, "f", "TypeError");
    const done = `
      function f() {
        let valueReads = 0;
        const iterable = {
          [Symbol.iterator]() {
            return {
              next() {
                return {
                  done: true,
                  get value() { valueReads++; return 1; }
                };
              }
            };
          }
        };
        const a = [...iterable];
        return [a.length, valueReads];
      }`;
    expectVM(done, "f", [0, 0]);
  });

  it("Array.prototype[Symbol.iterator] 被改写时走自定义迭代器", () => {
    const src = `
      function f() {
        const orig = Array.prototype[Symbol.iterator];
        Array.prototype[Symbol.iterator] = function () {
          let i = 0;
          return { next() { return { done: i >= 2, value: 10 + i++ }; } };
        };
        try {
          return [...[1, 2], 3].join(",");
        } finally {
          Array.prototype[Symbol.iterator] = orig;
        }
      }`;
    expectVMMatchesNative(src, "f", []);
  });
});

describe("计算键方法直接命名与原生展开指令", () => {
  it("对象 / 类的计算键方法与访问器创建时即带最终名称", () => {
    const src = `
      function f(k) {
        const s = Symbol("s");
        const proto = { base() { return this.v; } };
        const o = {
          __proto__: proto,
          v: 1,
          [k]() { return 2; },
          [s]() { return super.base() + 10; },
        };
        class C {
          v = 4;
          [k]() { return this.v; }
          static [s]() { return 5; }
          get [k]() { return 6; }
        }
        const c = new C();
        return [
          o[k].name,
          o[s].name,
          o[k](),
          o[s](),
          "prototype" in o[k],
          C.prototype[k].name,
          C[s].name,
          c[k],
          Object.getOwnPropertyDescriptor(C.prototype, k).get.name,
        ];
      }`;
    expectVMMatchesNative(src, "f", ["m"]);
    const { module } = compile(
      `function f(k) { const o = { [k]() { return 1; } }; class C { get [k]() { return 2; } } return [o, C]; }`,
      { functionName: "f", sourceType: "script" },
    );
    const asm = disassemble(module);
    expect(asm).toContain("MAKE_NAMED_METHOD");
    expect(asm).not.toContain("SET_FUNCTION_NAME_KEY");
  });

  it("计算键方法求值顺序与 TDZ 仍正确", () => {
    const tdz = `function f() { const o = { [k]() { return 1; } }; let k = "a"; return o; }`;
    expectVMThrows(tdz, "f", "ReferenceError");
    const order = `
      function f() {
        const log = [];
        const o = {
          [log.push("k1") && "m"]() {},
          [log.push("k2") && "m"]() {},
        };
        return [log.join(","), o.m.name];
      }`;
    expectVMMatchesNative(order, "f");
  });

  it("单个展开使用原生展开指令，不再走裸数组与逐元素循环", () => {
    const src = `
      function f(a) {
        const g = (x, y) => x + y;
        return [[...a], g(...a), new Array(...a).length];
      }`;
    expectVMMatchesNative(src, "f", [[1, 2]]);
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    const asm = disassemble(module);
    expect(asm).toContain("SPREAD_TO_ARRAY");
    expect(asm).not.toContain("SPREAD_NEXT");
    expect(asm).not.toContain("FINALIZE_ARRAY");
  });

  it("混合多段展开使用 SPREAD_APPEND 并保持迭代协议语义", () => {
    const src = `
      function f(a) {
        const log = [];
        const iterable = {
          get [Symbol.iterator]() {
            log.push("get-iter");
            let i = 0;
            return function () {
              return {
                next() {
                  return i < 2 ? { done: false, value: ++i } : { done: true };
                },
                return() { log.push("closed"); return {}; },
              };
            };
          },
        };
        const orig = Array.prototype[Symbol.iterator];
        Array.prototype[Symbol.iterator] = function* () { yield 8; };
        try {
          const arr = [...a, ...iterable, 3];
          let thrown = "";
          try {
            const bad = [...a, ...{
              [Symbol.iterator]() {
                return {
                  next() {
                    return {
                      done: false,
                      get value() { throw new Error("boom"); },
                    };
                  },
                  return() { log.push("throwing-close"); return {}; },
                };
              },
            }];
            void bad;
          } catch (e) { thrown = e.message; }
          return [arr.join(","), thrown, log.join(",")];
        } finally {
          Array.prototype[Symbol.iterator] = orig;
        }
      }`;
    expectVMMatchesNative(src, "f", [[1, 2]]);
    const { module } = compile(`function f(a, b) { return [...a, ...b, 9]; }`, {
      functionName: "f",
      sourceType: "script",
    });
    const asm = disassemble(module);
    expect(asm).toContain("SPREAD_APPEND");
    expect(asm).not.toContain("SPREAD_NEXT");
  });
});

describe("ToPropertyKey 与计算键对象字面量语义", () => {
  it("对象键按 string 提示求原始值，并支持返回 Symbol", () => {
    const src = `
      function f() {
        const s = Symbol("x");
        const k1 = { [Symbol.toPrimitive](hint) { return hint === "string" ? "p" : "bad"; } };
        const k2 = { [Symbol.toPrimitive](hint) { return hint === "string" ? s : "bad"; } };
        const k3 = { toString() { return "ts"; }, valueOf() { return "vo"; } };
        const k4 = { toString() { return "ts2"; }, valueOf() { return 7; } };
        const o = { [k1]: 1, [k2]: 2, [k3]: 3, [k4]: 4 };
        return [o.p, o[s], o.ts, o["7"]];
      }`;
    expectVMMatchesNative(src, "f");
  });

  it("toString/valueOf 返回函数或对象时继续查找并最终抛 TypeError", () => {
    const fnResult = `
      function f() {
        const k = { toString() { return function () {}; }, valueOf() { return "fallback"; } };
        return { [k]: 1 }.fallback;
      }`;
    expectVMMatchesNative(fnResult, "f");
    const bad = `
      function f() {
        const k = { toString() { return {}; }, valueOf() { return {}; } };
        return { [k]: 1 };
      }`;
    expectVMThrows(bad, "f", "TypeError");
  });

  it("Symbol.toPrimitive 非可调用时抛 TypeError", () => {
    const src = `
      function f() {
        const k = { [Symbol.toPrimitive]: 1 };
        return { [k]: 1 };
      }`;
    expectVMThrows(src, "f", "TypeError");
  });

  it("原始值、Symbol 包装对象与数字/布尔/BigInt 键转换正确", () => {
    const src = `
      function f() {
        const s = Symbol("wrap");
        const o = {
          [Object(s)]: 1,
          [1.5]: 2,
          [true]: 3,
          [10n]: 4
        };
        return [o[s], o["1.5"], o.true, o["10"]];
      }`;
    expectVMMatchesNative(src, "f");
  });

  it("计算键 __proto__ 建自有属性，访问器混合属性保留原路径", () => {
    const src = `
      function f() {
        const p = { inherited: 1 };
        const o = { ["__proto__"]: p };
        const a = { get x() { return 1; }, [("y")]: 2 };
        return [
          Object.getPrototypeOf(o) === Object.prototype,
          Object.hasOwn(o, "__proto__"),
          o.__proto__ === p,
          a.x,
          a.y,
          Object.getOwnPropertyDescriptor(a, "x").get.name
        ];
      }`;
    expectVMMatchesNative(src, "f");
  });

  it("计算键只求值一次，且方法名推断与属性顺序一致", () => {
    const src = `
      function f() {
        const log = [];
        const key = { [Symbol.toPrimitive]() { log.push("k"); return "m"; } };
        const o = { [key]() { log.push("v"); return 1; }, z: 2 };
        return [o.m.name, o.m(), Object.keys(o).join(","), log.join("")];
      }`;
    expectVM(src, "f", ["m", 1, "m,z", "kv"]);
    expectVMMatchesNative(src, "f");
  });
});
