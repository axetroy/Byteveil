import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";

import { expectVM, expectVMThrows, native, runVM } from "./helpers.js";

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
    // 折叠结果内联在循环计划的常量里（循环已合并为 LOOP_PLAN）。
    const plan = module.constants.find(
      (value) => typeof value === "string" && value.startsWith('{"k":'),
    );
    expect(plan).toBeDefined();
    expect(JSON.parse(String(plan)).v).toEqual([3, "9"]);
    for (const n of [0, 1, 5]) {
      expect(runVM(source, "f", [n])).toBe(native(source, "f", [n]));
    }
  });

  it("负零与正零在常量池中保持可区分", () => {
    const source = `function f() {
      const zero = 0;
      const negZero = '-2' * 0;
      return Object.is(negZero, zero) ? 1 : 2;
    }`;
    expect(runVM(source, "f")).toBe(2);
    expect(runVM(source, "f")).toBe(native(source, "f"));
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

describe("常量条件分支折叠（死分支不生成字节码）", () => {
  const hasDeadConstant = (source: string, prefix = "dead-"): boolean => {
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    return module.constants.some(
      (value) => typeof value === "string" && value.startsWith(prefix),
    );
  };

  it("const 绑定的 if / 逻辑短路 / 空值合并死分支被折叠", () => {
    const source = `function f(a) {
      const OFF = false;
      const ON = 1;
      const N = 2;
      if (OFF) {
        return "dead-if-" + a;
      }
      let r = "ok";
      OFF && (r = "dead-and");
      ON || (r = "dead-or");
      N ?? (r = "dead-nullish");
      return r;
    }`;
    expect(hasDeadConstant(source)).toBe(false);
    for (const a of [0, 1, "x"]) {
      expect(runVM(source, "f", [a])).toBe(native(source, "f", [a]));
      expect(runVM(source, "f", [a])).toBe("ok");
    }
  });

  it("短路结果被后续表达式使用时语义保持一致", () => {
    const source = `function f() {
      const Z = 0;
      const T = 2;
      const U = null;
      const a = Z || "fallback";
      const b = T && "used";
      const c = Z ?? "dead-nullish";
      const d = T || "dead-or";
      const e = U ?? "nullish";
      return [a, b, c, d, e].join("|");
    }`;
    expect(hasDeadConstant(source)).toBe(false);
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe("fallback|used|0|2|nullish");
  });

  it("未初始化的 let（undefined）条件同样可折叠且不丢 TDZ 初始化", () => {
    const source = `function f() {
      let k;
      if (k) {
        return "dead-let";
      }
      k = 1;
      return k;
    }`;
    expect(hasDeadConstant(source)).toBe(false);
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe(1);
  });

  it("while 条件为常量绑定假值时循环体被整体裁掉", () => {
    const source = `function f() {
      let out = "a";
      const NEVER = false;
      while (NEVER) {
        out = "dead-loop";
      }
      return out;
    }`;
    expect(hasDeadConstant(source)).toBe(false);
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe("a");
  });

  it("有副作用的非纯条件保持运行时求值且只求值一次", () => {
    const source = `function f() {
      let calls = 0;
      const probe = () => {
        calls++;
        return false;
      };
      if (probe()) {
        return "dead-probe";
      }
      return calls;
    }`;
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe(1);
  });

  it("try / catch / finally 中的常量分支折叠后异常边保持正确", () => {
    const source = `function f(x) {
      let out = "";
      try {
        const K = false;
        if (K) {
          out += "dead-try";
        } else {
          out += "live";
        }
        if (x) throw new Error("boom");
      } catch (e) {
        const K2 = true;
        if (K2) {
          out += "-caught";
        } else {
          out += "dead-catch";
        }
      } finally {
        const K3 = 0;
        if (K3) {
          out += "dead-finally";
        } else {
          out += "-fin";
        }
      }
      return out;
    }`;
    expect(hasDeadConstant(source)).toBe(false);
    for (const x of [0, 1]) {
      expect(runVM(source, "f", [x])).toBe(native(source, "f", [x]));
    }
    expect(runVM(source, "f", [0])).toBe("live-fin");
    expect(runVM(source, "f", [1])).toBe("live-caught-fin");
  });

  it("闭包捕获的绑定即使初值为常量也不折叠分支", () => {
    const source = `function f() {
      let flag = false;
      const read = () => flag;
      const toggle = () => {
        flag = true;
      };
      if (read()) {
        return "before";
      }
      toggle();
      if (read()) {
        return "after";
      }
      return "none";
    }`;
    expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    expect(runVM(source, "f", [])).toBe("after");
  });
});

describe("复合赋值与自增的常量传播", () => {
  const compileF = (source: string) =>
    compile(source, { functionName: "f", sourceType: "script" });

  it("常量累加与位运算赋值的结果继续参与折叠", () => {
    const add = `function f() { let x = 1; x += 2; return x * x; }`;
    expect(compileF(add).module.constants).toContain(9);
    expect(runVM(add, "f", [])).toBe(native(add, "f", []));
    expect(runVM(add, "f", [])).toBe(9);

    const bit = `function f() { let x = 6; x &= 3; return x * x; }`;
    expect(compileF(bit).module.constants).toContain(4);
    expect(runVM(bit, "f", [])).toBe(native(bit, "f", []));
    expect(runVM(bit, "f", [])).toBe(4);

    const chain = `function f() { let a = 1; a += 2; let b = a * a; b += 1; return b * b; }`;
    expect(compileF(chain).module.constants).toContain(100);
    expect(runVM(chain, "f", [])).toBe(native(chain, "f", []));
    expect(runVM(chain, "f", [])).toBe(100);
  });

  it("自增在数值与 BigInt 上传播，字符串仍按 ToNumeric 语义执行", () => {
    const num = `function f() { let x = 1; x++; return x * x; }`;
    expect(compileF(num).module.constants).toContain(4);
    expectVM(num, "f", 4);

    const big = `function f() { let x = 2n; x++; return x * x; }`;
    expect(compileF(big).module.constants).toContain(9n);
    expectVM(big, "f", 9n);

    // `x++` 不是 `x + 1`：字符串 "5" 先转成数字 6，不能折成 "51"。
    const str = `function f() { let x = "5"; x++; return x * 2; }`;
    expectVM(str, "f", 12);
  });

  it("对 const 的复合赋值不记常量且仍抛 TypeError", () => {
    const source = `function f() { const c = 1; c += 2; return c; }`;
    expectVMThrows(source, "f", "TypeError");
  });
});

describe("常量 switch 跳转表折叠", () => {
  const compileF = (source: string) =>
    compile(source, { functionName: "f", sourceType: "script" });
  const switchSource = (literal: string) => `function f() {
    const K = ${literal};
    let r;
    switch (K) {
      case 0: r = "dead-0"; break;
      case 1: r = "dead-1"; break;
      case 2: r = "live-two"; break;
      case 3: r = "dead-3"; break;
      default: r = "live-default"; break;
    }
    return r;
  }`;

  it("命中 case 与落入 default 都折叠为直接跳转", () => {
    const hit = switchSource("2");
    const hitModule = compileF(hit);
    expect(disassemble(hitModule.module)).not.toContain("SWITCH_INT_TABLE");
    expect(
      hitModule.module.constants.filter(
        (value) => typeof value === "string" && value.startsWith("dead-"),
      ),
    ).toEqual([]);
    expect(runVM(hit, "f", [])).toBe(native(hit, "f", []));
    expect(runVM(hit, "f", [])).toBe("live-two");

    // 字符串 / 小数 / 越界值都不命中跳转表，应落到 default。
    for (const literal of ['"2"', "2.5", "-1", "9", "0 / 0"]) {
      const source = switchSource(literal);
      const { module } = compileF(source);
      expect(disassemble(module), literal).not.toContain("SWITCH_INT_TABLE");
      expect(runVM(source, "f", [])).toBe(native(source, "f", []));
      expect(runVM(source, "f", [])).toBe("live-default");
    }
  });

  it("常量判别值的边界整数与 -0 语义保持正确", () => {
    for (const literal of ["0", "-0", "3"]) {
      const source = switchSource(literal);
      expect(runVM(source, "f", [])).toBe(native(source, "f", []));
    }
  });
});
