import { describe, it } from "vitest";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

/**
 * 融合指令（累加 / 回边比较 / 属性读取）的运行时差分回归。
 *
 * 这些 opcode 由 IR 优化器按固定指令形状生成；只检查 IR 节点类型无法保证
 * 运行时分支（长度、TDZ、严格模式）执行到位，因此用原生执行逐例对比。
 */
describe("融合指令运行时（累加与回边比较）", () => {
  it("局部变量复合赋值（右操作数为局部变量）", () => {
    const src = `
      function f(a, b) {
        let s = a;
        s += b; s -= b; s *= b; s /= b; s %= b;
        return String(s);
      }`;
    expectVMMatchesNative(src, "f", [100, 7]);
    expectVMMatchesNative(src, "f", [3, 5]);
    expectVMMatchesNative(src, "f", [1n, 3n]);
  });

  it("局部变量复合赋值（右操作数为常量）", () => {
    const src = `
      function f(a) {
        let s = a;
        s += 10; s -= 3; s *= 2; s /= 4; s %= 5;
        return String(s);
      }`;
    expectVMMatchesNative(src, "f", [100]);
    expectVMMatchesNative(src, "f", [-7]);
  });

  it("数组元素累加到局部变量（五种算术）", () => {
    const src = `
      function f(arr) {
        let s = 120;
        for (let i = 0; i < arr.length; i++) {
          s += arr[i];
          s -= arr[i];
          s *= arr[i];
          s /= arr[i];
          s %= 97;
        }
        return String(s);
      }`;
    expectVMMatchesNative(src, "f", [[2, 3, 4]]);
  });

  it("对象属性复合赋值（常量与局部操作数）", () => {
    const src = `
      function f(x) {
        const obj = { p: 5, q: 20 };
        obj.p += 10; obj.p -= 3; obj.p *= 2; obj.p /= 5; obj.p %= 7;
        obj.q += x; obj.q -= x; obj.q *= x; obj.q /= x; obj.q %= x;
        return [obj.p, obj.q];
      }`;
    expectVMMatchesNative(src, "f", [3]);
  });

  it("闭包上值复合赋值（局部与上值右操作数）", () => {
    const src = `
      function f(x) {
        let s = 200;
        let t = 17;
        function g(v) {
          s += v; s -= v; s *= v; s /= v; s %= v;
          t += x; t -= x; t *= x; t /= x; t %= x;
        }
        g(x);
        return [String(s), String(t)];
      }`;
    expectVMMatchesNative(src, "f", [5]);
  });

  it("s += a * b 累加融合", () => {
    const src = `
      function f(s, a, b) {
        s += a * b;
        s -= a * b;
        return s;
      }`;
    expectVMMatchesNative(src, "f", [10, 3, 4]);
  });

  it("自增自减语句（inc-local / dec-local）", () => {
    const src = `
      function f(a) {
        let i = a;
        i++; ++i; i--; --i;
        let count = 0;
        for (let j = 0; j < 3; j++) count++;
        return [i, count];
      }`;
    expectVMMatchesNative(src, "f", [10]);
  });

  it("属性读取融合（GET_PROPERTY_LOCAL_CONST）", () => {
    const src = `
      function f(obj) {
        return obj.a + obj.b;
      }`;
    expectVMMatchesNative(src, "f", [{ a: 2, b: 3 }]);
  });

  it("升序回边融合：局部上界八种比较运算符", () => {
    const less = `
      function f(n) {
        let s = 0;
        for (let i = 0; i < n; i++) s += i;
        return s;
      }`;
    expectVMMatchesNative(less, "f", [5]);

    const lessEq = `
      function f(n) {
        let s = 0;
        for (let i = 0; i <= n; i++) s += i;
        return s;
      }`;
    expectVMMatchesNative(lessEq, "f", [5]);

    const greater = `
      function f(n) {
        let s = 0;
        for (let i = n; i > 0; i--) s += i;
        return s;
      }`;
    expectVMMatchesNative(greater, "f", [5]);

    const greaterEq = `
      function f(n) {
        let s = 0;
        for (let i = n; i >= 0; i--) s += i;
        return s;
      }`;
    expectVMMatchesNative(greaterEq, "f", [5]);

    const strictEq = `
      function f() {
        let count = 0;
        let target = 0;
        for (let i = 0; i === target; i++) {
          count++;
          target = 5;
        }
        return count;
      }`;
    expectVMMatchesNative(strictEq, "f", []);

    const strictNeq = `
      function f() {
        let count = 0;
        for (let i = 0; i !== 3; i++) count++;
        return count;
      }`;
    expectVMMatchesNative(strictNeq, "f", []);

    const looseEq = `
      function f() {
        let count = 0;
        let target = 0;
        for (let i = 0; i == target; i++) {
          count++;
          target = 5;
        }
        return count;
      }`;
    expectVMMatchesNative(looseEq, "f", []);

    const looseNeq = `
      function f() {
        let count = 0;
        for (let i = 0; i != 3; i++) count++;
        return count;
      }`;
    expectVMMatchesNative(looseNeq, "f", []);
  });

  it("升序回边融合：属性上界八种比较运算符", () => {
    const less = `
      function f(box) {
        let s = 0;
        for (let i = 0; i < box.limit; i++) s += i;
        return s;
      }`;
    expectVMMatchesNative(less, "f", [{ limit: 5 }]);

    const lessEq = `
      function f(box) {
        let s = 0;
        for (let i = 0; i <= box.limit; i++) s += i;
        return s;
      }`;
    expectVMMatchesNative(lessEq, "f", [{ limit: 5 }]);

    const greater = `
      function f(box) {
        let s = 0;
        for (let i = box.limit; i > 0; i--) s += i;
        return s;
      }`;
    expectVMMatchesNative(greater, "f", [{ limit: 5 }]);

    const greaterEq = `
      function f(box) {
        let s = 0;
        for (let i = box.limit; i >= 0; i--) s += i;
        return s;
      }`;
    expectVMMatchesNative(greaterEq, "f", [{ limit: 5 }]);

    const strictEq = `
      function f() {
        const box = { limit: 0 };
        let count = 0;
        for (let i = 0; i === box.limit; i++) {
          count++;
          box.limit = 5;
        }
        return count;
      }`;
    expectVMMatchesNative(strictEq, "f", []);

    const strictNeq = `
      function f() {
        const box = { limit: 3 };
        let count = 0;
        for (let i = 0; i !== box.limit; i++) count++;
        return count;
      }`;
    expectVMMatchesNative(strictNeq, "f", []);

    const looseEq = `
      function f() {
        const box = { limit: 0 };
        let count = 0;
        for (let i = 0; i == box.limit; i++) {
          count++;
          box.limit = 5;
        }
        return count;
      }`;
    expectVMMatchesNative(looseEq, "f", []);

    const looseNeq = `
      function f() {
        const box = { limit: 3 };
        let count = 0;
        for (let i = 0; i != box.limit; i++) count++;
        return count;
      }`;
    expectVMMatchesNative(looseNeq, "f", []);
  });

  it("operandWidth=2 时融合指令同样按宽操作数读取", () => {
    const extras = Array.from({ length: 300 }, (_, i) => `"k${i}"`).join(",");
    const src = `
      function f(arr, x) {
        const obj = { p: 4, q: 8 };
        let s = 10;
        for (let i = 0; i < arr.length; i++) {
          s += arr[i];
          s -= arr[i];
          s *= arr[i];
          s /= arr[i];
          s %= 1000;
        }
        obj.p += 5;
        obj.q += x;
        let t = 20;
        function g(v) {
          t += v;
          t -= x;
        }
        g(x);
        const big = [${extras}];
        return [s, obj.p, obj.q, t, big.length, big[299]];
      }`;
    expectVMMatchesNative(src, "f", [[1, 2, 3], 2]);
  });

  it("融合指令保留 const 绑定抛错语义", () => {
    expectVMThrows(
      `function f(a, b) { const s = a; s += b; return s; }`,
      "f",
      "TypeError",
      [1, 2],
    );
    expectVMThrows(
      `function f() { const c = 1; c += 2; return c; }`,
      "f",
      "TypeError",
    );
    expectVMThrows(
      `function f(arr) { const s = 1; s += arr[0]; return s; }`,
      "f",
      "TypeError",
      [[3]],
    );
    expectVMThrows(
      `function f() { const c = 1; c++; return c; }`,
      "f",
      "TypeError",
    );
  });

  it("融合指令保留 TDZ 抛错语义", () => {
    expectVMThrows(
      `function f() { s += 1; let s = 2; return s; }`,
      "f",
      "ReferenceError",
    );
    expectVMThrows(
      `function f() { const obj = { p: 1 }; obj.p += later; let later = 2; return obj.p; }`,
      "f",
      "ReferenceError",
    );
  });
});
