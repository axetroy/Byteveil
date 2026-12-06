import { describe, it } from "vitest";

import { expectVMMatchesNative } from "./helpers.js";

describe("生成器 function* / yield", () => {
  it("逐个 next()", () => {
    const src = [
      "function f() {",
      "  function* g() { yield 1; yield 2; }",
      "  var it = g();",
      "  return [it.next().value, it.next().value, it.next().done];",
      "}",
    ].join("\n");
    expectVMMatchesNative(src);
  });

  it("for...of 遍历生成器", () => {
    const src = [
      "function f(n) {",
      "  function* g(k) { for (var i = 0; i < k; i++) yield i; }",
      "  var s = 0;",
      "  for (var x of g(n)) s += x;",
      "  return s;",
      "}",
    ].join("\n");
    expectVMMatchesNative(src, "f", [4]);
  });

  it("next(v) 回传值作为 yield 结果", () => {
    const src = [
      "function f() {",
      "  function* g() { var x = yield 1; return x; }",
      "  var it = g();",
      "  it.next();",
      "  return it.next(5).value;",
      "}",
    ].join("\n");
    expectVMMatchesNative(src);
  });

  it("生成器对象可迭代（展开）", () => {
    const src = [
      "function f() {",
      "  function* g() { yield 1; yield 2; yield 3; }",
      "  return [...g()].join(',');",
      "}",
    ].join("\n");
    expectVMMatchesNative(src);
  });

  it("生成器内 return 提前结束", () => {
    const src = [
      "function f() {",
      "  function* g() { yield 1; return 9; yield 2; }",
      "  var it = g();",
      "  var a = it.next();",
      "  var b = it.next();",
      "  return [a.value, b.value, b.done];",
      "}",
    ].join("\n");
    expectVMMatchesNative(src);
  });

  it("闭包与生成器", () => {
    const src = [
      "function f(n) {",
      "  function* g() { var i = 0; while (i < n) { yield i; i++; } }",
      "  var s = 0;",
      "  for (var x of g()) s += x;",
      "  return s;",
      "}",
    ].join("\n");
    expectVMMatchesNative(src, "f", [5]);
  });

  it("参数解构错误在调用时抛出（数组）", () => {
    // 生成器调用只执行 prologue（参数初始化），嵌套解构失败必须同步抛出，
    // 不能延迟到首次 next()。用精确 pauseAt 边界避免跳过 body 起点之后的
    // 解构续接块。
    const src = [
      "function f() {",
      "  function* g([[x]]) {}",
      "  try {",
      "    g([null]);",
      "    return 'no-throw';",
      "  } catch (e) {",
      "    return e instanceof TypeError;",
      "  }",
      "}",
    ].join("\n");
    expectVMMatchesNative(src);
  });

  it("参数解构错误在调用时抛出（对象）", () => {
    const src = [
      "function f() {",
      "  function* g({ a }) {}",
      "  try {",
      "    g(null);",
      "    return 'no-throw';",
      "  } catch (e) {",
      "    return e instanceof TypeError;",
      "  }",
      "}",
    ].join("\n");
    expectVMMatchesNative(src);
  });

  it("参数解构在 prologue 完成后再恢复 body", () => {
    // 解构续接块排在 body 起点之后，修复后 prologue 必须执行完这些块，
    // 再在 body 起点精确暂停；首次 next() 应看到解构后的值。
    const src = [
      "function f() {",
      "  function* g([[x]]) { yield x; }",
      "  var it = g([['ok']]);",
      "  return it.next().value;",
      "}",
    ].join("\n");
    expectVMMatchesNative(src);
  });
});
