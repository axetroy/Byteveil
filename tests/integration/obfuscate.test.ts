import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { obfuscate } from "@byteveil/core";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "byteveil-m3-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function runNode(code: string): Promise<string> {
  const file = join(dir, "out.js");
  await writeFile(file, code);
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

  it("常量池扰动 + Runtime 裁剪输出可运行", async () => {
    const src = `/* @virtualize */ function f(a) { return a + 1; }\nconsole.log(f(41));`;
    const { code } = obfuscate(src, {
      seed: 1,
      obfuscation: { constantPoolShuffle: true, trimRuntime: true },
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
});
