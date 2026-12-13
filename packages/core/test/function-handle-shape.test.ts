import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

/**
 * 句柄构造的形态约束。
 *
 * `makeFunction` 不再用 `Object.defineProperty` 写 `name` / `length`：包装器用
 * 「计算键」定义属性，让引擎在创建时按 SetFunctionName 写入 `name`、按形参个数
 * 写入 `length`（见 `Runtime.makeFunction` 上方的工厂表）。这条优化的前提是
 * **形态与原生完全一致**，所以这里逐项钉死：值、属性描述符、可构造性、
 * `prototype` 的有无。`expectVM` 同时比对字面期望与原生执行结果。
 */
function probe(decl: string): string {
  return `function f() {
  ${decl}
  var d = function (k) {
    var p = Object.getOwnPropertyDescriptor(fn, k);
    return p === undefined ? "none" : [p.value, p.writable, p.enumerable, p.configurable];
  };
  var kind;
  try { new fn(); kind = "constructable"; } catch (e) { kind = e.constructor.name; }
  return {
    name: fn.name,
    length: fn.length,
    nameDesc: d("name"),
    lengthDesc: d("length"),
    ownPrototype: Object.hasOwn(fn, "prototype"),
    kind: kind,
    isFunction: typeof fn === "function",
  };
}`;
}

/** `length` / `name` 的期望描述符：只读、不可枚举、可配置。 */
function desc(value: unknown): unknown[] {
  return [value, false, false, true];
}

describe("函数句柄的 name / length 形态", () => {
  it("匿名函数表达式：name 取绑定名，length 取形参个数", () => {
    expectVM(probe(`var fn = function (x) { return x; };`), "f", {
      name: "fn",
      length: 1,
      nameDesc: desc("fn"),
      lengthDesc: desc(1),
      ownPrototype: true,
      kind: "constructable",
      isFunction: true,
    });
  });

  it("命名函数表达式保留自身名字", () => {
    expectVM(probe(`var fn = function inner(a, b) { return a + b; };`), "f", {
      name: "inner",
      length: 2,
      nameDesc: desc("inner"),
      lengthDesc: desc(2),
      ownPrototype: true,
      kind: "constructable",
      isFunction: true,
    });
  });

  it("0 参函数的 length 为 0", () => {
    expectVM(probe(`var fn = function () { return 1; };`), "f", {
      name: "fn",
      length: 0,
      nameDesc: desc("fn"),
      lengthDesc: desc(0),
      ownPrototype: true,
      kind: "constructable",
      isFunction: true,
    });
  });

  it("形参超过表宽（>4）仍得到正确 length", () => {
    expectVM(
      probe(`var fn = function (a, b, c, d, e, g) { return a; };`),
      "f",
      {
        name: "fn",
        length: 6,
        nameDesc: desc("fn"),
        lengthDesc: desc(6),
        ownPrototype: true,
        kind: "constructable",
        isFunction: true,
      },
    );
  });

  it("方法简写：非构造器且没有自有 prototype", () => {
    expectVM(
      probe(`var obj = { method(x, y) { return x; } }; var fn = obj.method;`),
      "f",
      {
        name: "method",
        length: 2,
        nameDesc: desc("method"),
        lengthDesc: desc(2),
        ownPrototype: false,
        kind: "TypeError",
        isFunction: true,
      },
    );
  });

  it("计算键方法名按属性名写入", () => {
    expectVM(
      probe(
        `var key = "weird name"; var obj = { [key](x) { return x; } }; var fn = obj[key];`,
      ),
      "f",
      {
        name: "weird name",
        length: 1,
        nameDesc: desc("weird name"),
        lengthDesc: desc(1),
        ownPrototype: false,
        kind: "TypeError",
        isFunction: true,
      },
    );
  });

  it("箭头函数：非构造器、无 prototype、5 参走回落分支", () => {
    expectVM(probe(`var fn = (a, b, c, d, e) => a + b + c + d + e;`), "f", {
      name: "fn",
      length: 5,
      nameDesc: desc("fn"),
      lengthDesc: desc(5),
      ownPrototype: false,
      kind: "TypeError",
      isFunction: true,
    });
  });

  it("生成器函数：非构造器但有自有 prototype", () => {
    expectVM(probe(`var fn = function* (x) { yield x; };`), "f", {
      name: "fn",
      length: 1,
      nameDesc: desc("fn"),
      lengthDesc: desc(1),
      ownPrototype: true,
      kind: "TypeError",
      isFunction: true,
    });
  });

  it("异步函数：非构造器、无 prototype", () => {
    expectVM(probe(`var fn = async function (x) { return x; };`), "f", {
      name: "fn",
      length: 1,
      nameDesc: desc("fn"),
      lengthDesc: desc(1),
      ownPrototype: false,
      kind: "TypeError",
      isFunction: true,
    });
  });

  it("没有推断来源的匿名函数得到空串", () => {
    expectVM(
      probe(`var fn = (function () { return function () {}; })();`),
      "f",
      {
        name: "",
        length: 0,
        nameDesc: desc(""),
        lengthDesc: desc(0),
        ownPrototype: true,
        kind: "constructable",
        isFunction: true,
      },
    );
  });
});

describe("句柄调用语义不受包装器形参表影响", () => {
  it("实参多于形参时整包转发", () => {
    expectVM(
      `function f() {
        var g = function (a) { return [arguments.length, a, arguments[2]]; };
        return g(1, 2, 3);
      }`,
      "f",
      [3, 1, 3],
    );
  });

  it("call / apply / bind 仍可用，bind 后 length 递减", () => {
    expectVM(
      `function f() {
        var g = function (a, b) { return a + b + this.k; };
        var bound = g.bind({ k: 10 }, 1);
        return [g.call({ k: 1 }, 1, 2), g.apply({ k: 2 }, [1, 2]), bound(2), bound.length];
      }`,
      "f",
      [4, 5, 13, 1],
    );
  });

  it("句柄自身没有 caller / arguments 自有属性", () => {
    expectVM(
      `function f() {
        var g = function (a) { return a; };
        return [Object.hasOwn(g, "caller"), Object.hasOwn(g, "arguments")];
      }`,
      "f",
      [false, false],
    );
  });
});
