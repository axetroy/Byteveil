import { describe, expect, it } from "vitest";

import { native, runVM, expectVM } from "./helpers.js";

describe("解构声明 / spread", () => {
  it("数组解构声明", () => {
    const src = `function f(a) { var [x, y] = a; return x + y; }`;
    expect(runVM(src, "f", [[1, 2]])).toBe(native(src, "f", [[1, 2]]));
  });

  it("对象解构声明", () => {
    const src = `function f(o) { var { x, y } = o; return x * y; }`;
    expect(runVM(src, "f", [{ x: 2, y: 3 }])).toBe(
      native(src, "f", [{ x: 2, y: 3 }]),
    );
  });

  it("嵌套解构 + 默认值", () => {
    const src = `function f(o) { var { a: [x, y = 5] } = o; return x + y; }`;
    expect(runVM(src, "f", [{ a: [1] }])).toBe(native(src, "f", [{ a: [1] }]));
  });

  it("数组解构 rest", () => {
    const src = `function f(a) { var [x, ...rest] = a; return rest.join(","); }`;
    expect(runVM(src, "f", [[1, 2, 3]])).toBe(native(src, "f", [[1, 2, 3]]));
  });

  it("数组字面量 spread", () => {
    const src = `function f(a, b) { return [0, ...a, 9].concat(b).join(","); }`;
    expect(runVM(src, "f", [[1, 2], [3]])).toBe(
      native(src, "f", [[1, 2], [3]]),
    );
  });

  it("对象字面量 spread", () => {
    const src = `function f(a) { var o = { x: 1, ...a, z: 3 }; return o.x + o.y + o.z; }`;
    expect(runVM(src, "f", [{ y: 2 }])).toBe(native(src, "f", [{ y: 2 }]));
  });

  it("调用参数 spread", () => {
    const src = `function f(a) { return Math.max(...a); }`;
    expect(runVM(src, "f", [[3, 1, 4]])).toBe(native(src, "f", [[3, 1, 4]]));
  });

  it("成员调用 spread 保留 this", () => {
    const src = `function f(o, a) { return o.m(...a); }`;
    const obj = {
      v: 10,
      m(this: { v: number }, x: number, y: number) {
        return this.v + x + y;
      },
    };
    expect(runVM(src, "f", [obj, [1, 2]])).toBe(
      native(src, "f", [obj, [1, 2]]),
    );
  });

  it("for-of 数组解构循环变量", () => {
    const src = `function f(xs) { var s = 0; for (const [a, b] of xs) { s += a + b; } return s; }`;
    expect(
      runVM(src, "f", [
        [
          [1, 2],
          [3, 4],
        ],
      ]),
    ).toBe(
      native(src, "f", [
        [
          [1, 2],
          [3, 4],
        ],
      ]),
    );
  });

  it("for-of 对象解构循环变量", () => {
    const src = `function f(xs) { var s = ""; for (const { x } of xs) { s += x; } return s; }`;
    expect(runVM(src, "f", [[{ x: "a" }, { x: "b" }]])).toBe(
      native(src, "f", [[{ x: "a" }, { x: "b" }]]),
    );
  });

  it("for-of 解构默认值", () => {
    const src = `function f(xs) { var s = 0; for (const [a = 1] of xs) { s += a; } return s; }`;
    expect(runVM(src, "f", [[[], [5]]])).toBe(native(src, "f", [[[], [5]]]));
  });

  it("数组展开字符串（走迭代协议）", () => {
    const src = `function f(s) { return [...s].join("|"); }`;
    expect(runVM(src, "f", ["abc"])).toBe(native(src, "f", ["abc"]));
  });

  it("数组展开 Set 等可迭代对象", () => {
    const src = `function f(s) { return [...s].join(","); }`;
    expect(runVM(src, "f", [new Set([1, 2, 3])])).toBe(
      native(src, "f", [new Set([1, 2, 3])]),
    );
  });

  it("数组展开把空洞转为 undefined", () => {
    const src = `function f(a) { var r = [...a]; return [r.length, r[1] === undefined]; }`;
    // 用构造出的稀疏数组（避免源码字面量触发 no-sparse-arrays）。
    const arr = new Array(3);
    arr[0] = 1;
    arr[2] = 3;
    expect(runVM(src, "f", [arr])).toEqual(native(src, "f", [arr]));
  });

  it("对象展开忽略 null / undefined", () => {
    const src = `function f(a) { var o = { x: 1, ...a, y: 2 }; return [o.x, o.y]; }`;
    expect(runVM(src, "f", [null])).toEqual(native(src, "f", [null]));
    expect(runVM(src, "f", [undefined])).toEqual(native(src, "f", [undefined]));
  });

  it("对象展开复制自有可枚举属性", () => {
    const src = `function f(a) { var o = { ...a }; return Object.keys(o).join(","); }`;
    const proto = { inherited: 1 };
    const obj = Object.create(proto);
    obj.own = 2;
    expect(runVM(src, "f", [obj])).toBe(native(src, "f", [obj]));
  });

  it("混合展开与普通元素", () => {
    const src = `function f(a, b) { return [0, ...a, 5, ...b, 9].join(","); }`;
    expect(runVM(src, "f", [[1, 2], [3]])).toBe(
      native(src, "f", [[1, 2], [3]]),
    );
  });

  it("解构默认 / rest", () => {
    const src = `
      function f() {
        var [a = 1, b = 2, ...r] = [undefined, 5, 6, 7];
        return [a, b, r];
      }`;
    expectVM(src, "f", [1, 5, [6, 7]]);
  });

  it("嵌套解构", () => {
    const src = `function f() { var { a: { b } } = { a: { b: 5 } }; return b; }`;
    expectVM(src, "f", 5);
  });

  it("对象解构 rest 排除已消费键", () => {
    const src = `function f(o) { const { a, ...rest } = o; return [a, Object.keys(rest).join(",")]; }`;
    expect(runVM(src, "f", [{ a: 1, b: 2, c: 3 }])).toEqual(
      native(src, "f", [{ a: 1, b: 2, c: 3 }]),
    );
  });

  it("for-of 对象解构 rest（循环内删除已消费键）", () => {
    const src = `
      function f(list) {
        var out = [];
        for (const { x, ...rest } of list) {
          out.push(x, Object.keys(rest).join(","));
        }
        return out;
      }`;
    const list = [
      { x: 1, y: 2, z: 3 },
      { x: 4, extra: 5 },
    ];
    expect(runVM(src, "f", [list])).toEqual(native(src, "f", [list]));
  });

  it("for-of 嵌套解构 rest", () => {
    const src = `
      function f(list) {
        var out = [];
        for (const { a: [head, ...tail], ...rest } of list) {
          out.push(head, tail.join("|"), Object.keys(rest).join(","));
        }
        return out;
      }`;
    const list = [
      { a: [1, 2, 3], b: 4 },
      { a: [5], c: 6, d: 7 },
    ];
    expect(runVM(src, "f", [list])).toEqual(native(src, "f", [list]));
  });

  it("数组展开不触发 Array.prototype 索引 setter", () => {
    const src = `
      function f() {
        var hits = 0;
        Object.defineProperty(Array.prototype, "0", {
          set(v) { hits++; },
          configurable: true,
        });
        var b = [...[2]];
        var args = [3];
        function take(x) { return x; }
        var c = take(...args);
        delete Array.prototype[0];
        return [hits, b.length, Object.hasOwn(b, "0"), b[0], c].join("|");
      }
    `;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });
});
