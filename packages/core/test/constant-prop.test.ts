import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { native, runVM } from "./helpers.js";

/**
 * 中端数据流：跨块常量传播 + 死存储删除。
 *
 * 常量传播把「可证明恒为某字面量」的槽位读取换成字面量，之后由窥孔规则融合成
 * `binary-const`；死存储删除把读已被消掉的临时写入退化为 `pop`。
 * 这里同时验证「确实优化了」与「该保守的地方必须保守」。
 */

/** 编译后入口函数的 op 序列。 */
function opSequence(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks[0]!.instructions.map((instruction) => instruction.op);
}

describe("常量传播", () => {
  it("常量之间的运算折叠，变量与常量的运算保留更省的槽位形式", () => {
    const source = `function f(a) { const A = 7, B = 11; return a * A + B * B; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = opSequence(source);
    // `B * B` 在编译期折叠为 121。
    expect(module.constants).toContain(121);
    // `a * A` 走 `mul-locals`：它只有一条指令，比「替换成常量再融成
    // `load-local` + `binary-const`」少占 1 字节，所以单边常量的二元运算
    // 刻意不做替换。
    expect(ops).toContain("mul-locals");
    expect(ops.filter((op) => op === "load-local")).toHaveLength(0);
    expect(runVM(source, "f", [3])).toBe(native(source, "f", [3]));
  });

  it("循环体内的常量运算同样被折叠", () => {
    const source = `function f(n) {
      const K = 3;
      let s = 0;
      for (let i = 0; i < n; i++) {
        s = s + K * K;
      }
      return s;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    // 循环头的事实由预头块与回边合并而来；回边首轮尚未算出时若直接参与
    // 合并，这里的 `K * K` 就永远折不掉。
    expect(module.constants).toContain(9);
    for (const n of [0, 1, 5]) {
      expect(runVM(source, "f", [n])).toBe(native(source, "f", [n]));
    }
  });

  it("循环体内的常量读取同样被传播", () => {
    const source = `function f(n) {
      const STEP = 3;
      let s = 0;
      for (let i = 0; i < n; i++) {
        s += STEP * i;
      }
      return s;
    }`;
    for (const n of [0, 1, 5]) {
      expect(runVM(source, "f", [n])).toBe(native(source, "f", [n]));
    }
  });

  it("被闭包捕获的绑定不参与传播", () => {
    const source = `function f(a) {
      let k = 1;
      const read = () => k;
      k = 2;
      return a * k + read();
    }`;
    expect(runVM(source, "f", [3])).toBe(native(source, "f", [3]));
  });

  it("分支上取值不同的绑定在汇合点不再视为常量", () => {
    const source = `function f(a) {
      let k;
      if (a > 0) k = 1; else k = 2;
      return k * 10;
    }`;
    for (const a of [1, -1, 0]) {
      expect(runVM(source, "f", [a])).toBe(native(source, "f", [a]));
    }
  });

  it("异常处理器入口不继承任何常量状态", () => {
    const source = `function f(a) {
      let k = 1;
      try {
        k = a;
        throw new Error("x");
      } catch (e) {
        return k;
      }
      return k;
    }`;
    for (const a of [5, -3]) {
      expect(runVM(source, "f", [a])).toBe(native(source, "f", [a]));
    }
  });

  it("映射 arguments 把写入回传给形参时不被当作常量", () => {
    const source = `function f(a) {
      arguments[0] = 9;
      return a * 2;
    }`;
    expect(runVM(source, "f", [3])).toBe(native(source, "f", [3]));
  });

  it("循环变量按迭代重写后不残留上一轮的常量", () => {
    const source = `function f(n) {
      let s = "";
      for (let i = 0; i < n; i++) {
        const doubled = i;
        s += doubled + ",";
      }
      return s;
    }`;
    for (const n of [0, 2, 3]) {
      expect(runVM(source, "f", [n])).toBe(native(source, "f", [n]));
    }
  });

  it("对 const 的赋值抛错，不改变其常量取值", () => {
    const source = `function f() {
      const x = 1;
      try {
        x = 2;
      } catch (e) {
        return x;
      }
      return x;
    }`;
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
  });

  it("命名函数表达式体内的自赋值被忽略", () => {
    const source = `function f() {
      let ref = function g() {
        g = 1;
        return g;
      };
      return ref() === ref;
    }`;
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
  });

  it("对象常量（RegExp）不参与替换", () => {
    const source = `function f(a) {
      const re = /a/;
      return re === re && re.test(a) ? 1 : 0;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions.length).toBe(1);
    expect(runVM(source, "f", ["aaa"])).toBe(native(source, "f", ["aaa"]));
    expect(runVM(source, "f", ["bbb"])).toBe(native(source, "f", ["bbb"]));
  });
});
