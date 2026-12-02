import { describe, expect, it } from "vitest";

import { compile, executeFunction } from "@byteveil/core";

function native(source: string, name: string): (...args: unknown[]) => unknown {
  return new Function(`${source}\nreturn ${name};`)() as (
    ...args: unknown[]
  ) => unknown;
}

function runVM(source: string, name: string, args: unknown[] = []): unknown {
  const { module } = compile(source, { functionName: name });
  return executeFunction(module, 0, { args });
}

describe("A 类：模板字面量 / 标签模板", () => {
  it("简单插值", () => {
    const src = "function f(a) { return `x${a}y`; }";
    expect(runVM(src, "f", [1])).toBe(native(src, "f")(1));
  });

  it("多段插值与转义", () => {
    const src = "function f(a, b) { return `a\\n${a}-${b}\\tend`; }";
    expect(runVM(src, "f", [1, 2])).toBe(native(src, "f")(1, 2));
  });

  it("值强制转换为字符串", () => {
    const src = "function f(o) { return `${o}`; }";
    const obj = {
      toString() {
        return "obj";
      },
    };
    expect(runVM(src, "f", [obj])).toBe(native(src, "f")(obj));
  });

  it("标签模板传入 strings 与 raw", () => {
    const src =
      "function f(a) { function tag(s, v) { return [s[0], s[1], s.raw[1], v]; } return tag`hi ${a} done`; }";
    expect(runVM(src, "f", [7])).toEqual(native(src, "f")(7));
  });

  it("成员标签保留 this", () => {
    const src = "function f(o, a) { return o.tag`v${a}`; }";
    const obj = {
      p: "!",
      tag(this: { p: string }, s: string[], v: number) {
        return String(s[0]) + v + this.p;
      },
    };
    expect(runVM(src, "f", [obj, 3])).toBe(native(src, "f")(obj, 3));
  });
});
