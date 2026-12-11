import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { native, runVM } from "./helpers.js";

describe("模板字面量 / 标签模板", () => {
  it("简单插值", () => {
    const src = "function f(a) { return `x${a}y`; }";
    expect(runVM(src, "f", [1])).toBe(native(src, "f", [1]));
  });

  it("多段插值与转义", () => {
    const src = "function f(a, b) { return `a\\n${a}-${b}\\tend`; }";
    expect(runVM(src, "f", [1, 2])).toBe(native(src, "f", [1, 2]));
  });

  it("值强制转换为字符串", () => {
    const src = "function f(o) { return `${o}`; }";
    const obj = {
      toString() {
        return "obj";
      },
    };
    expect(runVM(src, "f", [obj])).toBe(native(src, "f", [obj]));
  });

  it("标签模板传入 strings 与 raw", () => {
    const src =
      "function f(a) { function tag(s, v) { return [s[0], s[1], s.raw[1], v]; } return tag`hi ${a} done`; }";
    expect(runVM(src, "f", [7])).toEqual(native(src, "f", [7]));
  });

  it("成员标签保留 this", () => {
    const src = "function f(o, a) { return o.tag`v${a}`; }";
    const obj = {
      p: "!",
      tag(this: { p: string }, s: string[], v: number) {
        return String(s[0]) + v + this.p;
      },
    };
    expect(runVM(src, "f", [obj, 3])).toBe(native(src, "f", [obj, 3]));
  });

  it("多段标签模板的 cooked / raw 与缓存一致", () => {
    const src =
      "function f(a,b,c,d){ function tag(s,...v){ return [s.join('|'), s.raw.join('|'), v.join(',')]; } " +
      "var first = tag`x${a}y${b}z${c}w${d}`; var second = tag`x${a}y${b}z${c}w${d}`; " +
      "return [first, second, first[0] === second[0]]; }";
    expect(runVM(src, "f", [1, 2, 3, 4])).toEqual(
      native(src, "f", [1, 2, 3, 4]),
    );
  });

  it("非法转义的 cooked 为 undefined、raw 保留原文", () => {
    const src =
      "function f(){ function tag(s){ return [s[0], s.raw[0], 0 in s]; } return tag`\\unicode`; }";
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("标签模板数组不再使用索引常量", () => {
    const src = "function f(t,a){ return t`a${a}b${a}c${a}d${a}e${a}`; }";
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.constants).not.toContain(0);
    expect(module.constants).not.toContain(1);
    expect(module.constants).not.toContain(2);
    expect(module.constants).not.toContain(3);
    expect(module.constants).not.toContain(4);
  });
});
