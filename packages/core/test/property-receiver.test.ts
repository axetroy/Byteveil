import { describe, expect, it } from "vitest";

import { native, expectVMMatchesNative, runVM } from "./helpers.js";

/**
 * 属性读取的 receiver 语义（`base[key]` vs `Reflect.get(Object(base), key, base)`）。
 *
 * 运行时把「取属性」实现成键控读取 `base[key]`：规范里非对象基对象先 `ToObject`，
 * 再以**原始值**为 receiver 取属性，这正是 `base[key]` 的语义。这组用例守住三件
 * 容易写错的事：原始值 receiver 不被装箱、私有成员仍按品牌校验、getter 拿到的是
 * 原始值。
 */
describe("属性读取的 receiver 语义", () => {
  it("原始值接收者：字符串 / 数字 / 布尔 / symbol 的属性读取", () => {
    expect(runVM(`function f() { return "abc".length; }`, "f")).toBe(3);
    expect(runVM(`function f() { return "abc"[1]; }`, "f")).toBe("b");
    expect(runVM(`function f() { return (1.5).toFixed(0); }`, "f")).toBe("2");
    expect(runVM(`function f() { return true.toString(); }`, "f")).toBe("true");
    expect(
      runVM(
        `function f() { return Symbol.iterator.toString().slice(0, 6); }`,
        "f",
      ),
    ).toBe("Symbol");
    expect(runVM(`function f() { return (10n).toString(); }`, "f")).toBe("10");
    // 越界下标与不存在的属性一律 undefined，不抛错。
    expect(runVM(`function f() { return "abc"[9]; }`, "f")).toBeUndefined();
    expect(runVM(`function f() { return (1).nope; }`, "f")).toBeUndefined();
  });

  it("原型上的 getter 拿到的 this 是原始值，不是装箱对象", () => {
    // getter 必须自己声明严格模式：sloppy 函数的 this 会被装箱（原生同样如此，
    // 所以这里对比的是「严格 getter + 原始值接收者」这一组合）。
    const src = `
      function f() {
        Object.defineProperty(String.prototype, "__probe", {
          get() { "use strict"; return typeof this + ":" + this; },
          configurable: true,
        });
        try {
          return "xy".__probe;
        } finally {
          delete String.prototype.__probe;
        }
      }
    `;
    expect(runVM(src, "f")).toBe("string:xy");
    expectVMMatchesNative(src, "f");
  });

  it("null / undefined 接收者抛 TypeError，私有成员仍按品牌校验", () => {
    expect(() => runVM(`function f(o) { return o.a; }`, "f", [null])).toThrow(
      TypeError,
    );
    const src = `
      function f() {
        class C { #x = 1; static get(o) { return o.#x; } }
        try { return C.get({}); } catch (e) { return e.constructor.name; }
      }
    `;
    expect(runVM(src, "f")).toBe("TypeError");
  });

  it("数组下标读写、getter 与 setter 走同一条路径", () => {
    const src = `
      function f() {
        const arr = [1, 2, 3];
        let out = arr[0] + arr[2] + arr.length;
        const obj = {
          _v: 1,
          get v() { return this._v * 10; },
          set v(x) { this._v = x; },
        };
        obj.v = 4;
        return out + obj.v;
      }
    `;
    expect(runVM(src, "f")).toBe(47);
  });

  it("严格模式给原始值属性赋值抛 TypeError", () => {
    const src = `
      function f() {
        "use strict";
        try { (5).x = 1; return "no throw"; } catch (e) { return e.constructor.name; }
      }
    `;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("非严格模式给原始值属性赋值静默忽略", () => {
    const src = `function f() { (5).x = 1; return "ok"; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });
});
