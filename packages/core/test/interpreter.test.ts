import { describe, expect, it } from "vitest";

import { type BytecodeModule } from "@byteveil/core";
import {
  BytecodeBuilder,
  execute,
  makeVMFunction,
} from "@byteveil/core/advanced";

// 便捷执行：构建模块并以给定实参运行入口函数。
function run(build: (b: BytecodeBuilder) => void, args: unknown[] = []) {
  const b = new BytecodeBuilder();
  build(b);
  const mod: BytecodeModule = b.build();
  return execute(mod, { args });
}

describe("解释器：算术与局部槽位", () => {
  it("add(a, b) 返回 a + b", () => {
    const result = run(
      (b) => {
        b.beginFunction({ name: "add", paramCount: 2, localCount: 3 });
        b.loadLocal(0).loadLocal(1).add().storeLocal(2).loadLocal(2).return_();
        b.endFunction();
      },
      [2, 3],
    );
    expect(result).toBe(5);
  });

  it("sub / mul / div 语义与原生一致", () => {
    const build = (op: "sub" | "mul" | "div") => (b: BytecodeBuilder) => {
      b.beginFunction({ paramCount: 2 });
      b.loadLocal(0).loadLocal(1);
      b[op]();
      b.return_();
      b.endFunction();
    };
    expect(run(build("sub"), [10, 4])).toBe(6);
    expect(run(build("mul"), [10, 4])).toBe(40);
    expect(run(build("div"), [10, 4])).toBe(2.5);
  });

  it("ADD 保留字符串拼接语义（而非强制数字相加）", () => {
    const result = run(
      (b) => {
        b.beginFunction({ paramCount: 2 });
        b.loadLocal(0).loadLocal(1).add().return_();
        b.endFunction();
      },
      ["foo", "bar"],
    );
    expect(result).toBe("foobar");
  });
});

describe("解释器：条件分支", () => {
  // abs(n) { if (n < 0) return -n; return n; }
  const buildAbs = (b: BytecodeBuilder) => {
    b.beginFunction({ name: "abs", paramCount: 1 });
    b.loadLocal(0).pushConst(0).lt().jumpIfFalse("L1");
    b.loadLocal(0).neg().return_();
    b.label("L1");
    b.loadLocal(0).return_();
    b.endFunction();
  };

  it("负数返回相反数", () => {
    expect(run(buildAbs, [-5])).toBe(5);
  });

  it("正数原样返回", () => {
    expect(run(buildAbs, [5])).toBe(5);
  });
});

describe("解释器：比较与逻辑", () => {
  it("EQUAL_STRICT 与 NOT", () => {
    const result = run(
      (b) => {
        b.beginFunction({ paramCount: 2 });
        b.loadLocal(0).loadLocal(1).strictEq().not().return_();
        b.endFunction();
      },
      [1, 1],
    );
    expect(result).toBe(false);
  });
});

describe("解释器：宿主互操作", () => {
  it("通过 thisArg 调用宿主方法", () => {
    const calls: unknown[][] = [];
    const globalObject = {
      logger: {
        log: (...args: unknown[]) => {
          calls.push(args);
        },
      },
    };

    const b = new BytecodeBuilder();
    b.beginFunction({ name: "callLog" });
    b.loadGlobal("logger"); // thisArg
    b.dup();
    b.pushConst("log");
    b.getProp(); // [logger, logFn]
    b.pushConst("hi");
    b.call(1); // this=logger, callee=logFn, args=["hi"]
    b.pushUndefined();
    b.return_();
    b.endFunction();

    execute(b.build(), { globalObject });
    expect(calls).toEqual([["hi"]]);
  });
});

describe("解释器：VM 内部函数调用", () => {
  it("通过 VM 函数句柄互相调用", () => {
    const globalObject = { helper: makeVMFunction(1) };

    const b = new BytecodeBuilder();
    // #0: return helper(5)
    b.beginFunction({ name: "main", localCount: 1 });
    b.pushUndefined(); // thisArg
    b.loadGlobal("helper"); // callee
    b.pushConst(5); // arg
    b.call(1);
    b.return_();
    b.endFunction();
    // #1: add(a, 10)
    b.beginFunction({ name: "helper", paramCount: 1 });
    b.loadLocal(0).pushConst(10).add().return_();
    b.endFunction();

    expect(execute(b.build(), { globalObject })).toBe(15);
  });
});

describe("解释器：异常与结束", () => {
  it("THROW 抛出栈顶值", () => {
    expect(() =>
      run((b) => {
        b.beginFunction();
        b.pushConst("boom");
        b.throw_();
        b.endFunction();
      }),
    ).toThrow("boom");
  });

  it("HALT 结束程序并返回 undefined", () => {
    const result = run((b) => {
      b.beginFunction();
      b.pushConst(1);
      b.halt();
      b.endFunction();
    });
    expect(result).toBeUndefined();
  });

  it("操作数栈下溢报错", () => {
    expect(() =>
      run((b) => {
        b.beginFunction();
        b.add();
        b.return_();
        b.endFunction();
      }),
    ).toThrow(/underflow/);
  });
});

describe("差分测试：VM 与原生结果一致", () => {
  const pairs: Array<[number, number]> = [
    [2, 3],
    [-5, 5],
    [0, 0],
    [1.5, 2.25],
    [Number.NaN, 1],
    [Number.POSITIVE_INFINITY, 2],
  ];

  const buildBinary =
    (op: "add" | "sub" | "mul" | "div") => (b: BytecodeBuilder) => {
      b.beginFunction({ paramCount: 2 });
      b.loadLocal(0).loadLocal(1);
      b[op]();
      b.return_();
      b.endFunction();
    };

  it("add/sub/mul/div 与原生运算逐一对齐", () => {
    for (const [a, b] of pairs) {
      expect(run(buildBinary("add"), [a, b])).toBe(a + b);
      expect(run(buildBinary("sub"), [a, b])).toBe(a - b);
      expect(run(buildBinary("mul"), [a, b])).toBe(a * b);
      expect(run(buildBinary("div"), [a, b])).toBe(a / b);
    }
  });
});
