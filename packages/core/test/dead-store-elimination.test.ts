/**
 * 普通局部绑定死存储删除的回归测试。
 *
 * 覆盖：
 * - 被后续写入覆盖且不再读取的 `store-local` 退化为 `pop`（计算本身保留）
 * - 有副作用的值计算（getter / valueOf）仍被执行
 * - TDZ 写入、sloppy 映射 arguments 形参、被闭包捕获的绑定、异常处理器
 *   可达的读取、条件分支与循环回边上的读取均不会被误删
 */
import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("普通局部死存储删除", () => {
  it("被覆盖且不再读取的写入退化为 pop", () => {
    const source = `function f(x) {
      let y = 0;
      y = x + 1;
      y = x + 2;
      return y;
    }`;
    const ops = irOps(source);
    expect(ops).toContain("pop");
    expect(ops).not.toContain("store-local");
    for (const x of [0, 1, -3, "a"]) {
      expectVMMatchesNative(source, "f", [x]);
    }
  });

  it("死存储的值计算仍执行（getter / valueOf 副作用保留）", () => {
    const source = `function f(o) {
      const log = [];
      let y = 0;
      y = o.v;
      y = 2;
      let z = 0;
      z = o.w + 1;
      z = 3;
      return [y, z, log.join(",")].join("|");
    }`;
    const ops = irOps(source);
    expect(ops).toContain("pop");
    expectVMMatchesNative(source, "f", [
      {
        get v() {
          return 1;
        },
        get w() {
          return { valueOf: () => 4 };
        },
      },
    ]);
  });

  it("TDZ 写入不被删除", () => {
    const source = `function f() {
      x = 1;
      x = 2;
      let x;
      return x;
    }`;
    expectVMThrows(source, "f", "ReferenceError");
  });

  it("sloppy 映射 arguments 的形参写入不被删除", () => {
    const source = `function f(x) {
      x = 2;
      return arguments[0];
    }`;
    expectVMMatchesNative(source, "f", [1]);
  });

  it("被闭包捕获的绑定写入不被删除", () => {
    const source = `function f() {
      let x = 0;
      const g = () => x;
      x = 1;
      x = 2;
      return g();
    }`;
    expectVMMatchesNative(source, "f", []);
  });

  it("条件分支上仍会被读取的写入不被删除", () => {
    const source = `function f(c, x) {
      let y = 0;
      y = x + 1;
      if (c) return y;
      y = x + 2;
      return y;
    }`;
    for (const args of [
      [true, 1],
      [false, 1],
    ]) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("异常处理器会读取的写入不被删除", () => {
    const source = `function f(c) {
      let y = 0;
      try {
        y = 5;
        if (c) throw new Error("boom");
      } catch (e) {
        return y + 1;
      }
      return y;
    }`;
    for (const c of [true, false]) {
      expectVMMatchesNative(source, "f", [c]);
    }
  });

  it("循环内跨迭代读取的写入不被删除", () => {
    const source = `function f(n) {
      let y = 0;
      let s = 0;
      for (let i = 0; i < n; i++) {
        y = i;
        s += y;
      }
      return s;
    }`;
    for (const n of [0, 1, 5]) {
      expectVMMatchesNative(source, "f", [n]);
    }
  });
});
