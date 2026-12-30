import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { obfuscate } from "@byteveil/core";

/** 指向本包 dist 的运行时入口：产物引用 createRuntime，测试里补上导入。 */
const runtimeEntry = pathToFileURL(
  join(
    import.meta.dirname,
    "..",
    "..",
    "packages",
    "core",
    "dist",
    "runtime-entry.js",
  ),
).href;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "byteveil-m3-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function runNode(code: string): Promise<string> {
  const file = join(dir, "out.mjs");
  await writeFile(
    file,
    `import { createRuntime } from ${JSON.stringify(runtimeEntry)};\nglobalThis.createRuntime = createRuntime;\n${code}`,
  );
  return execFileSync(process.execPath, [file], { encoding: "utf8" });
}

describe("M3 自包含输出", () => {
  it("iife 输出可在 Node 中运行", async () => {
    const src = `/* @virtualize */
function add(a, b) { return a + b; }
console.log(add(2, 3));`;
    const { code } = obfuscate(src, { format: "iife" });
    expect((await runNode(code)).trim()).toBe("5");
  });

  it("module 输出可在 Node 中运行", async () => {
    const src = `/* @virtualize */
function mul(a, b) { return a * b; }
console.log(mul(4, 5));`;
    const { code } = obfuscate(src, { format: "module" });
    expect((await runNode(code)).trim()).toBe("20");
  });

  it("commonjs 输出可在 Node 中以 require 运行", async () => {
    const src = `import { helper } from "./helper.cjs";
/* @virtualize */
export function f(x) { return helper(x) + 1; }
export default f(4);
export const tag = "cjs";`;
    const { code } = obfuscate(src, {
      format: "commonjs",
      runtime: { mode: "import" },
    });
    const runnable = code.replace(
      /require\("byteveil\/runtime[^"]*"\)/,
      `require(${JSON.stringify(fileURLToPath(runtimeEntry))})`,
    );
    await writeFile(
      join(dir, "helper.cjs"),
      "module.exports = { helper: (x) => x * 2 };\n",
    );
    const file = join(dir, "out.cjs");
    await writeFile(file, runnable);
    const stdout = execFileSync(
      process.execPath,
      [
        "-e",
        `const m = require(${JSON.stringify(file)}); console.log(m.f(5), m.default, m.tag);`,
      ],
      { encoding: "utf8" },
    );
    expect(stdout.trim()).toBe("11 9 cjs");
  });

  it("递归函数在 VM 中运行正确", async () => {
    const src = `/* @virtualize */
function fib(n) { if (n < 2) { return n; } return fib(n - 1) + fib(n - 2); }
console.log(fib(8));`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("21");
  });

  it("生成代码不依赖 Node 专有 API（浏览器兼容）", () => {
    const src = `/* @virtualize */ function f(x) { return x + 1; }`;
    const { code } = obfuscate(src);
    expect(code).not.toMatch(/\brequire\s*\(/);
    expect(code).not.toMatch(/\bprocess\./);
    expect(code).not.toContain("Buffer");
  });

  it("对象 / 数组输出正确", async () => {
    const src = `/* @virtualize */
function build() { const o = { a: 1, b: [2, 3] }; return o.b[1] + o.a; }
console.log(build());`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("4");
  });

  it("闭包输出正确", async () => {
    const src = `/* @virtualize */
function f() {
  var n = 0;
  function inc() { n += 1; return n; }
  return [inc(), inc(), inc()].join(",");
}
console.log(f());`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("1,2,3");
  });

  it("try / catch / finally 输出正确", async () => {
    const src = `/* @virtualize */
function f() {
  var log = "";
  try { throw "e"; } catch (e) { log += "c"; } finally { log += "f"; }
  return log;
}
console.log(f());`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("cf");
  });

  it("默认 / rest 参数输出正确", async () => {
    const src = `/* @virtualize */
function f(a, b = 10) { return a + b; }
console.log(f(5));`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("15");
  });

  it("类 / new 输出正确", async () => {
    const src = `/* @virtualize */
function f() {
  class C {
    constructor(x) { this.x = x; }
    get() { return this.x; }
  }
  return new C(7).get();
}
console.log(f());`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("7");
  });

  it("async / await 输出正确", async () => {
    const src = `/* @virtualize */
async function f() {
  var v = await Promise.resolve(5);
  return v + 1;
}
f().then((v) => console.log(v));`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("6");
  });

  it("seed 可复现且输出可运行", async () => {
    const src = `/* @virtualize */
function add(a, b) { return a + b; }
console.log(add(2, 3));`;
    const a = obfuscate(src, { seed: 123 }).code;
    const b = obfuscate(src, { seed: 123 }).code;
    expect(a).toBe(b);
    expect((await runNode(a)).trim()).toBe("5");
  });

  it("常量池扰动 + Opcode 随机化输出可运行", async () => {
    const src = `/* @virtualize */ function f(a) { return a + 1; }\nconsole.log(f(41));`;
    const { code } = obfuscate(src, {
      seed: 1,
      obfuscation: { constantPoolShuffle: true },
    });
    expect((await runNode(code)).trim()).toBe("42");
  });

  it("保留未修改的源码文本", async () => {
    const src = `/* @virtualize */
function add(a, b) { return a + b; }
function untouched() { return "keep me"; }
console.log(untouched());`;
    const { code } = obfuscate(src);
    // 未目标函数应原样保留
    expect(code).toContain('function untouched() { return "keep me"; }');
    expect((await runNode(code)).trim()).toBe("keep me");
  });

  it("源码中已有 __byteveil 时，运行时变量名避开冲突", async () => {
    const src = `/* @virtualize */
var __byteveil = 999;
/* @virtualize */
function f() { return 1; }
console.log(f(), __byteveil);`;
    const { code } = obfuscate(src);

    // 运行时变量名不应复用已有的 __byteveil，应使用 __byteveil1
    expect(code).toMatch(/var __byteveil1=/);
    // 原变量 __byteveil = 999 不应被覆盖
    expect(code).toContain("var __byteveil = 999;");

    // 函数 f 应正常返回 1，原变量 __byteveil 仍为 999
    expect((await runNode(code)).trim()).toBe("1 999");
  });

  it("多个函数被虚拟化时，运行时变量名不重复", async () => {
    const src = `/* @virtualize */
function f1() { return 1; }
/* @virtualize */
function f2() { return 2; }
/* @virtualize */
function f3() { return 3; }
console.log(f1(), f2(), f3());`;
    const { code } = obfuscate(src);

    // 每个运行时变量名只出现一次，且不重复
    const bvDecls = code.match(/var __byteveil\d*/g) || [];
    expect(bvDecls).toHaveLength(3);
    expect([...new Set(bvDecls)]).toHaveLength(3);
    expect(bvDecls).toContain("var __byteveil");
    expect(bvDecls).toContain("var __byteveil1");
    expect(bvDecls).toContain("var __byteveil2");

    expect((await runNode(code)).trim()).toBe("1 2 3");
  });

  it("源码中已有 createRuntime 时，不自动插入 import，由用户自行处理", async () => {
    const src = `/* @virtualize */
import { createRuntime } from "byteveil/runtime";
function f() { return 1; }
console.log(f());`;
    const { code } = obfuscate(src, {
      format: "module",
      runtime: { mode: "import" },
    });

    // 产物中不应自动生成 __byteveil = createRuntime(...) 行，由用户自己处理
    expect(code).not.toMatch(/var __byteveil = createRuntime\(/);

    // 产物中应包含提示用户自行处理的注释
    expect(code).toContain("用户需要自行提供 createRuntime");

    // 源码中的原始 import 应被原样保留
    expect(code).toContain('import { createRuntime } from "byteveil/runtime";');
  });

  it("用户覆盖 Array.prototype[Symbol.iterator] 后数组解构仍可迭代", async () => {
    const src = `/* @virtualize */
function run() {
  var orig = Array.prototype[Symbol.iterator];
  Array.prototype[Symbol.iterator] = function* () {
    if (this.length > 0) yield this[0];
    if (this.length > 1) yield this[1];
    if (this.length > 2) yield 42;
  };
  try {
    var [x, y, z] = [1, 2, 3];
    return [x, y, z].join(",");
  } finally {
    Array.prototype[Symbol.iterator] = orig;
  }
}
console.log(run());`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("1,2,42");
  });

  it("用户覆盖 Array.prototype[Symbol.iterator] 为生成器后 for-of 仍可迭代", async () => {
    const src = `/* @virtualize */
function run() {
  var orig = Array.prototype[Symbol.iterator];
  Array.prototype[Symbol.iterator] = function* () {
    for (var i = 0; i < this.length; i++) yield this[i] * 2;
  };
  try {
    var out = [];
    for (var v of [1, 2, 3]) { out.push(v); }
    return out.join(",");
  } finally {
    Array.prototype[Symbol.iterator] = orig;
  }
}
console.log(run());`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("2,4,6");
  });

  it("派生类继承内置构造器 Map（自包含运行时）", async () => {
    const src = `/* @virtualize */
function run() {
  class C extends Map {
    constructor() { super(); this.set("a", 1); }
  }
  var c = new C();
  return [c instanceof Map, c.size, c.get("a")].join(",");
}
console.log(run());`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("true,1,1");
  });

  it("派生类继承内置构造器 Array（自包含运行时）", async () => {
    const src = `/* @virtualize */
function run() {
  class C extends Array {
    constructor() { super(1, 2, 3); }
  }
  var c = new C();
  return [c instanceof Array, c.length, c[2]].join(",");
}
console.log(run());`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("true,3,3");
  });

  it("类方法中的 super（实例 / 静态 / 箭头）在自包含运行时正确", async () => {
    const src = `/* @virtualize */
function run() {
  class A {
    get x() { return 2; }
    m() { return 1; }
    static s() { return 10; }
  }
  class B extends A {
    m() {
      var f = () => super.x;
      return super.x + super.m() + f();
    }
    static s() { return super.s() + 5; }
  }
  return [new B().m(), B.s()].join(",");
}
console.log(run());`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("5,15");
  });

  it("空值合并用作计算属性键在自包含运行时正确", async () => {
    const src = `/* @virtualize */
function run() {
  var x;
  var o = { 1: 5, m() { return 7; } };
  return [o[x ?? 1], o[x ?? "m"]()].join(",");
}
console.log(run());`;
    const { code } = obfuscate(src);
    expect((await runNode(code)).trim()).toBe("5,7");
  });
});
