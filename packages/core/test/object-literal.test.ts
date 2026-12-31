import { describe, expect, it } from "vitest";

import { compile, decode, disassemble, serialize } from "@byteveil/core";
import { execute } from "@byteveil/core/advanced";

import { expectVM, expectVMThrows, native, runVM } from "./helpers.js";

describe("对象与数组字面量", () => {
  it("对象字面量", () => {
    const src = `function f() { return { a: 1, b: 2 }; }`;
    expectVM(src, "f", { a: 1, b: 2 });
  });

  it("数组字面量", () => {
    const src = `function f() { return [1, 2, 3]; }`;
    expectVM(src, "f", [1, 2, 3]);
  });

  it("嵌套对象 / 数组 + 计算属性访问", () => {
    const src = `function f(o, k) { return o[k]; }`;
    expectVM(src, "f", [10, 20], [{ a: [10, 20] }, "a"]);
  });

  it("计算属性键的对象字面量", () => {
    const src = `function f(k) { return { [k]: 1 }; }`;
    expectVM(src, "f", { x: 1 }, ["x"]);
  });

  it("数组空位视为 undefined", () => {
    const src = `function f() { return [1, , 3]; }`;
    expectVM(src, "f", [1, undefined, 3]);
  });

  it("对象展开", () => {
    const src = `function f() { return { ...{ a: 1 }, b: 2 }; }`;
    expectVM(src, "f", { a: 1, b: 2 });
  });

  it("对象方法简写没有自有 prototype 且不可构造", () => {
    expectVM(
      `function f() { const m = { method() {} }.method; return Object.prototype.hasOwnProperty.call(m, "prototype"); }`,
      "f",
      false,
    );
    expectVMThrows(
      `function f() { const m = { method() {} }.method; return new m(); }`,
      "f",
      "TypeError",
    );
  });

  it("访问器后同名数据属性不会触发 setter", () => {
    const src = `"use strict";
      function f() {
        let hit = false;
        const o = { get x() { hit = true; return 1; }, x: 2 };
        return o.x === 2 && hit === false;
      }`;
    expectVM(src, "f", true);
  });
});

describe("静态键对象字面量的紧凑编码", () => {
  it("静态属性只压入属性值，键随指令编码", () => {
    const src = `function f(a){ return {p0:a,p1:a,p2:a,p3:a,p4:a,p5:a,p6:a,p7:a,p8:a,p9:a}; }`;
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.code.length).toBeLessThan(80);
    expect(module.functions[0]!.localCount).toBeLessThan(6);
    const asm = disassemble(module);
    expect(asm).toContain("MAKE_OBJECT_KEYS");
    expect(asm).toContain("p0");
    for (let i = 0; i < 5; i++) expect(module.constants).not.toContain(i);
  });

  it("重复键后者覆盖前者，数字键转为字符串键", () => {
    expectVM(
      `function f(){ var o = {a:1, 2:3, a:4}; return [o.a, o[2]]; }`,
      "f",
      [4, 3],
    );
  });

  it("不触发 Object.prototype 上的 setter", () => {
    const src = `
      function f(){
        try {
          Object.defineProperty(Object.prototype, "x", {
            set: function(){ throw new Error("原型 setter 不应被调用"); },
            configurable: true
          });
          return {x: 7};
        } finally { delete Object.prototype.x; }
      }`;
    expectVM(src, "f", { x: 7 });
  });

  it("匿名函数值仍保留由键推断的 name", () => {
    const src = `function f(){ var o = {named: function(){}, arrow: () => {}}; return [o.named.name, o.arrow.name]; }`;
    expectVM(src, "f", ["named", "arrow"]);
  });

  it("Opcode 随机化后 MAKE_OBJECT 仍可执行", () => {
    const { module } = compile(
      `function f(){ return {a:1,b:2}.a + {a:1,b:2}.b; }`,
      {
        functionName: "f",
      },
    );
    expect(execute(decode(serialize({ ...module, seed: 2026 })))).toBe(3);
  });
});

describe("计算键数据属性的紧凑写入", () => {
  it("不再拼装描述符对象", () => {
    const src = `function f(k){ return {${Array.from(
      { length: 10 },
      (_, i) => `[k+${i}]:${i}`,
    ).join(",")}}; }`;
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.code.length).toBeLessThan(350);
    expect(module.constants).not.toContain("defineProperty");
    expect(module.constants).not.toContain("writable");
    expect(disassemble(module)).toContain("MAKE_OBJECT 10");
  });

  it("symbol 计算键与求值顺序", () => {
    const src = `
      function f(s, log){
        var o = { [s]: 1, [(log.push("k2"), "k2")]: 2 };
        return [o[s], o.k2, log.length];
      }`;
    // 两次执行必须各用全新的 log 数组，否则第二次会看到第一次的副作用。
    expect(runVM(src, "f", [Symbol("s"), []])).toEqual([1, 2, 1]);
    expect(native(src, "f", [Symbol("s"), []])).toEqual([1, 2, 1]);
  });

  it("访问器之后的计算键数据属性不触发 setter", () => {
    const src = `
      function f(k){
        var hit = false;
        var o = { get [k](){ hit = true; return 1; }, [k]: 2 };
        return [o[k], hit];
      }`;
    expectVM(src, "f", [2, false], ["x"]);
  });

  it("Opcode 随机化后 DEFINE_DATA_PROPERTY 仍可执行", () => {
    const { module } = compile(`function f(k){ return {[k]:7}.x; }`, {
      functionName: "f",
    });
    expect(
      execute(decode(serialize({ ...module, seed: 2026 })), {
        args: ["x"],
      }),
    ).toBe(7);
  });
});

describe("静态键方法名的紧凑编码", () => {
  it("方法名创建时一次成型，不再生成改名指令与 String() 调用", () => {
    const methods = Array.from(
      { length: 10 },
      (_, i) => `m${i}(){return this.p${i}}`,
    ).join(",");
    const src = `function f(a){ return {${methods}}; }`;
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.code.length).toBeLessThan(400);
    expect(disassemble(module)).toContain("MAKE_METHOD");
    expect(disassemble(module)).not.toContain("SET_FUNCTION_NAME");
    // 旧编码每个方法都会把 "String" 进常量池，新编码不应包含
    expect(module.constants).not.toContain("String");
    expect(module.constants).not.toContain("symbol");
    expect(module.constants).not.toContain("description");
  });

  it("方法名正确设置并可调用", () => {
    const src = `function f(){ var o = { m() { return 42; } }; return o.m(); }`;
    expectVM(src, "f", 42);
    expectVM(
      `function f(){ var o = { m: function() { return 7; } }; return o.m(); }`,
      "f",
      7,
    );
  });

  it("匿名函数表达式方法名由键推断", () => {
    const src = `function f(){ var o = { named: function(){}, arrow: () => {} }; return [o.named.name, o.arrow.name]; }`;
    expectVM(src, "f", ["named", "arrow"]);
  });

  it("有命名函数表达式不覆盖现有 name", () => {
    const src = `function f(){ var o = { m: function named() { return 1; } }; return o.m.name; }`;
    expectVM(src, "f", "named");
  });

  it("Opcode 随机化后 SET_FUNCTION_NAME 仍可执行", () => {
    const { module } = compile(`function f(){ return {m(){return 3}}; }`, {
      functionName: "f",
    });
    const result = execute(decode(serialize({ ...module, seed: 2026 }))) as {
      m: () => number;
    };
    expect(result.m()).toBe(3);
  });

  it("数值键和字符串键均正确", () => {
    expectVM(
      `function f(){ var o = { 0: "zero", 1: "one" }; return [o[0], o[1]]; }`,
      "f",
      ["zero", "one"],
    );
    expectVM(`function f(){ var o = { "x-y": 5 }; return o["x-y"]; }`, "f", 5);
  });

  it("单属性计算键方法对象字面量使用超指令", () => {
    const src = `function f(k){
      var s = Symbol("s");
      var proto = { base: function(){ return 3; } };
      var o1 = { [k](){ return 1; } };
      var o2 = { [s](){ return super.base(); } };
      Object.setPrototypeOf(o2, proto);
      var o3 = { ["__proto__"](){ return 4; } };
      return [
        o1[k].name,
        o1[k](),
        o2[s].name,
        o2[s](),
        Object.prototype.hasOwnProperty.call(o3, "__proto__"),
        Object.getPrototypeOf(o3) === Object.prototype,
      ];
    }`;
    expectVM(src, "f", ["m", 1, "[s]", 3, true, true], ["m"]);
    const { module } = compile(
      `function f(k){ return { [k](){ return 1; } }; }`,
      { functionName: "f", sourceType: "script" },
    );
    const asm = disassemble(module);
    expect(asm).toContain("MAKE_OBJECT_METHOD");
    expect(asm).not.toContain("MAKE_NAMED_METHOD");
  });
});
