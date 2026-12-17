import { describe, expect, it } from "vitest";

import { ReturnSignal } from "../src/runtime/vm/completion.js";
import {
  RESUME_DELEG,
  resumeDeleg,
  startDeleg,
  type DelegHost,
  type DelegState,
} from "../src/runtime/vm/features/delegation/state.js";
import type { VMFrame } from "../src/runtime/vm/types.js";

function makeFrame(): VMFrame {
  return { stack: [], sp: 0 } as unknown as VMFrame;
}

function makeHost(): DelegHost {
  return { site: -1, suspValue: undefined, deleg: undefined };
}

function expectThrowsValue(fn: () => unknown, expected: unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(expected);
}

function makeState(overrides: Partial<DelegState>): DelegState {
  return {
    it: undefined,
    next: undefined,
    mode: 0,
    st: 0,
    done: false,
    value: undefined,
    ...overrides,
  };
}

describe("yield* 委托状态机 startDeleg", () => {
  it("同步委托：非可迭代值抛 TypeError", () => {
    expect(() => startDeleg(makeHost(), makeFrame(), 5, false)).toThrow(
      TypeError,
    );
  });

  it("同步委托：迭代器方法不可调用抛 TypeError", () => {
    const iterable = { [Symbol.iterator]: 42 };
    expect(() => startDeleg(makeHost(), makeFrame(), iterable, false)).toThrow(
      "iterator method is not callable",
    );
  });

  it("同步委托：迭代器不是对象抛 TypeError", () => {
    const iterable = { [Symbol.iterator]: () => 5 };
    expect(() => startDeleg(makeHost(), makeFrame(), iterable, false)).toThrow(
      "iterator is not an object",
    );
  });

  it("同步委托：迭代器缺少 next 方法抛 TypeError", () => {
    const iterable = { [Symbol.iterator]: () => ({ next: 1 }) };
    expect(() => startDeleg(makeHost(), makeFrame(), iterable, false)).toThrow(
      "iterator has no next method",
    );
  });

  it("同步委托：首次 next 返回非对象抛 TypeError", () => {
    const iterable = { [Symbol.iterator]: () => ({ next: () => 5 }) };
    expect(() => startDeleg(makeHost(), makeFrame(), iterable, false)).toThrow(
      "iterator next() did not return an object",
    );
  });

  it("同步委托：首次 next 即 done 时压栈并返回 false", () => {
    const frame = makeFrame();
    const host = makeHost();
    let received: unknown = "unset";
    const iterable = {
      [Symbol.iterator]: () => ({
        next(arg: unknown) {
          received = arg;
          return { done: true, value: 7 };
        },
      }),
    };
    expect(startDeleg(host, frame, iterable, false)).toBe(false);
    expect(received).toBeUndefined();
    expect(frame.sp).toBe(1);
    expect(frame.stack[0]).toBe(7);
    expect(host.deleg).toBeUndefined();
  });

  it("同步委托：未完成时挂起并交付结果对象", () => {
    const frame = makeFrame();
    const host = makeHost();
    const first = { done: false, value: 1 };
    const iterable = {
      [Symbol.iterator]: () => ({ next: () => first }),
    };
    expect(startDeleg(host, frame, iterable, false)).toBe(true);
    expect(host.site).toBe(RESUME_DELEG);
    expect(host.deleg?.mode).toBe(0);
    expect(host.suspValue).toEqual({ type: "yield-star", value: first });
  });

  it("异步委托：优先使用 Symbol.asyncIterator", () => {
    const host = makeHost();
    const result = { value: Promise.resolve(1), done: false };
    const iterable = {
      [Symbol.asyncIterator]: () => ({ next: () => result }),
    };
    expect(startDeleg(host, makeFrame(), iterable, true)).toBe(true);
    expect(host.deleg?.mode).toBe(1);
    // mode 1 的 next() 结果是 promise / 原始待 await 值，直接交付挂起。
    expect(host.suspValue).toBe(result);
    expect(host.deleg?.st).toBe(1);
  });

  it("异步委托：asyncIterator 方法不可调用抛 TypeError", () => {
    const iterable = { [Symbol.asyncIterator]: 1 };
    expect(() => startDeleg(makeHost(), makeFrame(), iterable, true)).toThrow(
      "iterator method is not callable",
    );
  });

  it("异步委托：asyncIterator 返回非对象抛 TypeError", () => {
    const iterable = { [Symbol.asyncIterator]: () => "bad" };
    expect(() => startDeleg(makeHost(), makeFrame(), iterable, true)).toThrow(
      "iterator is not an object",
    );
  });

  it("异步委托：迭代器缺少 next 方法抛 TypeError", () => {
    const iterable = {
      [Symbol.asyncIterator]: () => ({ next: undefined }),
    };
    expect(() => startDeleg(makeHost(), makeFrame(), iterable, true)).toThrow(
      "iterator has no next method",
    );
  });

  it("异步委托：回退同步迭代器，缺少迭代方法抛 TypeError", () => {
    expect(() => startDeleg(makeHost(), makeFrame(), {}, true)).toThrow(
      "value is not async iterable",
    );
  });

  it("异步委托：回退同步迭代器，返回非对象抛 TypeError", () => {
    const iterable = { [Symbol.iterator]: () => 3 };
    expect(() => startDeleg(makeHost(), makeFrame(), iterable, true)).toThrow(
      "iterator is not an object",
    );
  });

  it("异步委托：回退同步迭代器，next 非对象结果抛 TypeError", () => {
    const iterable = {
      [Symbol.iterator]: () => ({ next: () => 3 }),
    };
    expect(() => startDeleg(makeHost(), makeFrame(), iterable, true)).toThrow(
      "iterator next() did not return an object",
    );
  });

  it("异步委托：回退同步迭代器按 mode 2 读取 done / value 并挂起 await", () => {
    const host = makeHost();
    const iterable = {
      [Symbol.iterator]: () => ({
        next: () => ({ done: false, value: Promise.resolve(8) }),
      }),
    };
    expect(startDeleg(host, makeFrame(), iterable, true)).toBe(true);
    expect(host.deleg?.mode).toBe(2);
    expect(host.deleg?.done).toBe(false);
    expect(host.deleg?.st).toBe(1);
    expect(host.suspValue).toEqual(Promise.resolve(8));
  });

  it("异步委托：回退同步迭代器 done 为真也挂起 await 值", () => {
    const host = makeHost();
    const iterable = {
      [Symbol.iterator]: () => ({ next: () => ({ done: true, value: 9 }) }),
    };
    expect(startDeleg(host, makeFrame(), iterable, true)).toBe(true);
    expect(host.deleg?.done).toBe(true);
    expect(host.suspValue).toBe(9);
  });
});

describe("yield* 委托状态机 resumeDeleg：DELEG_NEXT", () => {
  it("isThrow 与 ReturnSignal 直接外传", () => {
    const host = makeHost();
    const frame = makeFrame();
    host.deleg = makeState({ st: 1, mode: 2 });
    expect(() => resumeDeleg(host, frame, true, "err")).toThrow("err");
    const signal = new ReturnSignal(1);
    expectThrowsValue(() => resumeDeleg(host, frame, false, signal), signal);
  });

  it("mode 1：await 结果非对象抛 TypeError", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 1, mode: 1 });
    expect(() => resumeDeleg(host, makeFrame(), false, 5)).toThrow(
      "iterator next() did not return an object",
    );
  });

  it("mode 1：done 为真时压栈并结束委托", () => {
    const host = makeHost();
    const frame = makeFrame();
    host.deleg = makeState({ st: 1, mode: 1 });
    expect(
      resumeDeleg(host, frame, false, { done: true, value: "final" }),
    ).toBe(false);
    expect(frame.stack[0]).toBe("final");
    expect(host.deleg).toBeUndefined();
  });

  it("mode 1：done 为假时继续交付 value", () => {
    const host = makeHost();
    const frame = makeFrame();
    host.deleg = makeState({ st: 1, mode: 1 });
    expect(resumeDeleg(host, frame, false, { done: false, value: 4 })).toBe(
      true,
    );
    expect(host.deleg?.value).toBe(4);
    expect(host.suspValue).toEqual({ type: "yield-raw", value: 4 });
  });

  it("mode 2：done 为真时压栈 await 后的值", () => {
    const host = makeHost();
    const frame = makeFrame();
    host.deleg = makeState({ st: 1, mode: 2, done: true });
    expect(resumeDeleg(host, frame, false, 11)).toBe(false);
    expect(frame.stack[0]).toBe(11);
    expect(host.deleg).toBeUndefined();
  });

  it("mode 2：done 为假时把 await 值作为下一轮 yield 值", () => {
    const host = makeHost();
    const frame = makeFrame();
    host.deleg = makeState({ st: 1, mode: 2, done: false });
    expect(resumeDeleg(host, frame, false, 12)).toBe(true);
    expect(host.deleg?.value).toBe(12);
    expect(host.suspValue).toEqual({ type: "yield-raw", value: 12 });
  });
});

describe("yield* 委托状态机 resumeDeleg：DELEG_THROW", () => {
  it("isThrow 与 ReturnSignal 外传", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 2, mode: 1 });
    expect(() => resumeDeleg(host, makeFrame(), true, "boom")).toThrow("boom");
    const signal = new ReturnSignal(2);
    expectThrowsValue(
      () => resumeDeleg(host, makeFrame(), false, signal),
      signal,
    );
  });

  it("mode 1：结果非对象抛 TypeError", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 2, mode: 1 });
    expect(() => resumeDeleg(host, makeFrame(), false, 5)).toThrow(
      "iterator throw did not return an object",
    );
  });

  it("mode 1：done 为真结束委托", () => {
    const host = makeHost();
    const frame = makeFrame();
    host.deleg = makeState({ st: 2, mode: 1 });
    expect(resumeDeleg(host, frame, false, { done: true, value: "x" })).toBe(
      false,
    );
    expect(frame.stack[0]).toBe("x");
    expect(host.deleg).toBeUndefined();
  });

  it("mode 1：done 为假继续 yield", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 2, mode: 1 });
    expect(
      resumeDeleg(host, makeFrame(), false, { done: false, value: "y" }),
    ).toBe(true);
    expect(host.deleg?.value).toBe("y");
    expect(host.suspValue).toEqual({ type: "yield-raw", value: "y" });
  });

  it("mode 2：使用已记录的 done 与 await 值", () => {
    const host = makeHost();
    const frame = makeFrame();
    host.deleg = makeState({ st: 2, mode: 2, done: true });
    expect(resumeDeleg(host, frame, false, "done-value")).toBe(false);
    expect(frame.stack[0]).toBe("done-value");
    expect(host.deleg).toBeUndefined();

    const host2 = makeHost();
    host2.deleg = makeState({ st: 2, mode: 2, done: false });
    expect(resumeDeleg(host2, makeFrame(), false, "next-value")).toBe(true);
    expect(host2.deleg?.value).toBe("next-value");
    expect(host2.suspValue).toEqual({ type: "yield-raw", value: "next-value" });
  });
});

describe("yield* 委托状态机 resumeDeleg：DELEG_RETURN", () => {
  it("isThrow 与 ReturnSignal 外传", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 3, mode: 1 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow("e");
    const signal = new ReturnSignal(3);
    expectThrowsValue(
      () => resumeDeleg(host, makeFrame(), false, signal),
      signal,
    );
  });

  it("mode 1：结果非对象抛 TypeError", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 3, mode: 1 });
    expect(() => resumeDeleg(host, makeFrame(), false, 5)).toThrow(
      "iterator return did not return an object",
    );
  });

  it("mode 1：done 为真以 ReturnSignal 结束", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 3, mode: 1 });
    let caught: unknown;
    try {
      resumeDeleg(host, makeFrame(), false, { done: true, value: 42 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReturnSignal);
    expect((caught as ReturnSignal).value).toBe(42);
    expect(host.deleg).toBeUndefined();
  });

  it("mode 1：未完成继续 yield", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 3, mode: 1 });
    expect(
      resumeDeleg(host, makeFrame(), false, { done: false, value: 43 }),
    ).toBe(true);
    expect(host.deleg?.value).toBe(43);
  });

  it("mode 2：done 为真抛 ReturnSignal，未完成继续 yield", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 3, mode: 2, done: true });
    expect(() => resumeDeleg(host, makeFrame(), false, 1)).toThrow(
      ReturnSignal,
    );
    expect(host.deleg).toBeUndefined();

    const host2 = makeHost();
    host2.deleg = makeState({ st: 3, mode: 2, done: false });
    expect(resumeDeleg(host2, makeFrame(), false, 2)).toBe(true);
    expect(host2.deleg?.value).toBe(2);
  });
});

describe("yield* 委托状态机 resumeDeleg：DELEG_NO_RETURN / DELEG_CLOSE", () => {
  it("DELEG_NO_RETURN：isThrow 与 ReturnSignal 外传", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 4, mode: 1 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow("e");
    const signal = new ReturnSignal(4);
    expectThrowsValue(
      () => resumeDeleg(host, makeFrame(), false, signal),
      signal,
    );
  });

  it("DELEG_NO_RETURN：await 结果作为 ReturnSignal 结束", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 4, mode: 1 });
    let caught: unknown;
    try {
      resumeDeleg(host, makeFrame(), false, "v");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReturnSignal);
    expect((caught as ReturnSignal).value).toBe("v");
    expect(host.deleg).toBeUndefined();
  });

  it("DELEG_CLOSE：isThrow 与 ReturnSignal 外传", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 5, mode: 2 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow("e");
    const signal = new ReturnSignal(5);
    expectThrowsValue(
      () => resumeDeleg(host, makeFrame(), false, signal),
      signal,
    );
  });

  it("DELEG_CLOSE：结果非对象抛关闭错误", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 5, mode: 2 });
    expect(() => resumeDeleg(host, makeFrame(), false, 5)).toThrow(
      "iterator return did not return an object",
    );
  });

  it("DELEG_CLOSE：结果对象抛缺少 throw 方法 TypeError", () => {
    const host = makeHost();
    host.deleg = makeState({ st: 5, mode: 2 });
    expect(() => resumeDeleg(host, makeFrame(), false, {})).toThrow(
      "iterator does not provide a throw method",
    );
  });
});

describe("yield* 委托状态机 resumeDeleg：同步委托恢复", () => {
  it("普通 next：结果非对象抛 TypeError", () => {
    const host = makeHost();
    const it = { next: () => 5 };
    host.deleg = makeState({ it, next: it.next, st: 0, mode: 0 });
    expect(() => resumeDeleg(host, makeFrame(), false, undefined)).toThrow(
      "iterator next() did not return an object",
    );
  });

  it("普通 next：done 为真压栈并结束", () => {
    const host = makeHost();
    const frame = makeFrame();
    const it = { next: () => ({ done: true, value: 21 }) };
    host.deleg = makeState({ it, next: it.next, st: 0, mode: 0 });
    expect(resumeDeleg(host, frame, false, undefined)).toBe(false);
    expect(frame.stack[0]).toBe(21);
    expect(host.deleg).toBeUndefined();
  });

  it("普通 next：未完成时继续 yield-star 结果对象", () => {
    const host = makeHost();
    const it = { next: () => ({ done: false, value: 22 }) };
    host.deleg = makeState({ it, next: it.next, st: 0, mode: 0 });
    expect(resumeDeleg(host, makeFrame(), false, 5)).toBe(true);
    expect(host.suspValue).toEqual({
      type: "yield-star",
      value: { done: false, value: 22 },
    });
  });

  it("throw：缺少 throw 且无 return 时抛 TypeError", () => {
    const host = makeHost();
    const it = {};
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow(
      "iterator does not provide a throw method",
    );
  });

  it("throw：缺少 throw 但 return 不可调用时抛关闭错误", () => {
    const host = makeHost();
    const it = { return: 1 };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow(
      "iterator return method is not callable",
    );
  });

  it("throw：缺少 throw 但 return 返回非对象时抛关闭错误", () => {
    const host = makeHost();
    const it = { return: () => 1 };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow(
      "iterator return did not return an object",
    );
  });

  it("throw：缺少 throw 但 return 正常时抛缺少 throw 的 TypeError", () => {
    const host = makeHost();
    let closed = false;
    const it = {
      return: () => {
        closed = true;
        return {};
      },
    };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow(
      "iterator does not provide a throw method",
    );
    expect(closed).toBe(true);
  });

  it("throw：throw 不可调用抛 TypeError", () => {
    const host = makeHost();
    const it = { throw: 5 };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow(
      "iterator throw method is not callable",
    );
  });

  it("throw：throw 返回非对象抛 TypeError", () => {
    const host = makeHost();
    const it = { throw: () => 5 };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow(
      "iterator throw did not return an object",
    );
  });

  it("throw：结果 done 为真结束委托", () => {
    const host = makeHost();
    const frame = makeFrame();
    const it = { throw: () => ({ done: true, value: 23 }) };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expect(resumeDeleg(host, frame, true, "e")).toBe(false);
    expect(frame.stack[0]).toBe(23);
    expect(host.deleg).toBeUndefined();
  });

  it("throw：结果未完成继续 yield-star", () => {
    const host = makeHost();
    const inner = { done: false, value: 24 };
    const it = { throw: () => inner };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expect(resumeDeleg(host, makeFrame(), true, "e")).toBe(true);
    expect(host.suspValue).toEqual({ type: "yield-star", value: inner });
  });

  it("return：缺少 return 方法时原样抛 ReturnSignal", () => {
    const host = makeHost();
    const it = {};
    const signal = new ReturnSignal(1);
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expectThrowsValue(
      () => resumeDeleg(host, makeFrame(), false, signal),
      signal,
    );
  });

  it("return：return 不可调用抛 TypeError", () => {
    const host = makeHost();
    const it = { return: 1 };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expect(() =>
      resumeDeleg(host, makeFrame(), false, new ReturnSignal(1)),
    ).toThrow("iterator return method is not callable");
  });

  it("return：return 返回非对象抛 TypeError", () => {
    const host = makeHost();
    const it = { return: () => 1 };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expect(() =>
      resumeDeleg(host, makeFrame(), false, new ReturnSignal(1)),
    ).toThrow("iterator return did not return an object");
  });

  it("return：done 为真以 ReturnSignal 结束", () => {
    const host = makeHost();
    const it = { return: () => ({ done: true, value: 25 }) };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    let caught: unknown;
    try {
      resumeDeleg(host, makeFrame(), false, new ReturnSignal(1));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReturnSignal);
    expect((caught as ReturnSignal).value).toBe(25);
    expect(host.deleg).toBeUndefined();
  });

  it("return：未完成时继续 yield-star", () => {
    const host = makeHost();
    const inner = { done: false, value: 26 };
    const it = { return: () => inner };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 0 });
    expect(resumeDeleg(host, makeFrame(), false, new ReturnSignal(1))).toBe(
      true,
    );
    expect(host.suspValue).toEqual({ type: "yield-star", value: inner });
  });
});

describe("yield* 委托状态机 resumeDeleg：异步委托恢复", () => {
  it("throw：缺少 throw 且无 return 抛 TypeError", () => {
    const host = makeHost();
    const it = {};
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 2 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow(
      "iterator does not provide a throw method",
    );
  });

  it("throw：缺少 throw 且 return 不可调用抛 TypeError", () => {
    const host = makeHost();
    const it = { return: 1 };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 2 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow(
      "iterator return method is not callable",
    );
  });

  it("throw：缺少 throw 时挂起等待 return 关闭结果（DELEG_CLOSE）", () => {
    const host = makeHost();
    const closeResult = { done: true };
    const it = { return: () => closeResult };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 2 });
    expect(resumeDeleg(host, makeFrame(), true, "e")).toBe(true);
    expect(host.deleg?.st).toBe(5);
    expect(host.suspValue).toBe(closeResult);
  });

  it("throw：throw 不可调用抛 TypeError", () => {
    const host = makeHost();
    const it = { throw: 1 };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 2 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow(
      "iterator throw method is not callable",
    );
  });

  it("throw：mode 1 挂起等待 throw 结果", () => {
    const host = makeHost();
    const pending = Promise.resolve({ done: false, value: 1 });
    const it = { throw: () => pending };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 1 });
    expect(resumeDeleg(host, makeFrame(), true, "e")).toBe(true);
    expect(host.deleg?.st).toBe(2);
    expect(host.suspValue).toBe(pending);
  });

  it("throw：mode 2 结果非对象抛 TypeError", () => {
    const host = makeHost();
    const it = { throw: () => 5 };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 2 });
    expect(() => resumeDeleg(host, makeFrame(), true, "e")).toThrow(
      "iterator throw did not return an object",
    );
  });

  it("throw：mode 2 读取 done 并挂起 value", () => {
    const host = makeHost();
    const it = { throw: () => ({ done: true, value: 27 }) };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 2 });
    expect(resumeDeleg(host, makeFrame(), true, "e")).toBe(true);
    expect(host.deleg?.st).toBe(2);
    expect(host.deleg?.done).toBe(true);
    expect(host.suspValue).toBe(27);
  });

  it("return：缺少 return 时挂起等待收到的 return 值（DELEG_NO_RETURN）", () => {
    const host = makeHost();
    const it = {};
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 2 });
    expect(resumeDeleg(host, makeFrame(), false, new ReturnSignal(89))).toBe(
      true,
    );
    expect(host.deleg?.st).toBe(4);
    expect(host.suspValue).toBe(89);
  });

  it("return：return 不可调用抛 TypeError", () => {
    const host = makeHost();
    const it = { return: 1 };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 2 });
    expect(() =>
      resumeDeleg(host, makeFrame(), false, new ReturnSignal(1)),
    ).toThrow("iterator return method is not callable");
  });

  it("return：mode 1 挂起等待 return 结果", () => {
    const host = makeHost();
    const pending = Promise.resolve({ done: true, value: 1 });
    const it = { return: () => pending };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 1 });
    expect(resumeDeleg(host, makeFrame(), false, new ReturnSignal(2))).toBe(
      true,
    );
    expect(host.deleg?.st).toBe(3);
    expect(host.suspValue).toBe(pending);
  });

  it("return：mode 2 结果非对象抛 TypeError", () => {
    const host = makeHost();
    const it = { return: () => 5 };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 2 });
    expect(() =>
      resumeDeleg(host, makeFrame(), false, new ReturnSignal(2)),
    ).toThrow("iterator return did not return an object");
  });

  it("return：mode 2 读取 done 并挂起 value", () => {
    const host = makeHost();
    const it = { return: () => ({ done: true, value: 28 }) };
    host.deleg = makeState({ it, next: undefined, st: 0, mode: 2 });
    expect(resumeDeleg(host, makeFrame(), false, new ReturnSignal(2))).toBe(
      true,
    );
    expect(host.deleg?.st).toBe(3);
    expect(host.deleg?.done).toBe(true);
    expect(host.suspValue).toBe(28);
  });

  it("普通恢复：mode 1 直接挂起 next 结果", () => {
    const host = makeHost();
    const pending = Promise.resolve({ done: false, value: 1 });
    const it = { next: () => pending };
    host.deleg = makeState({
      it,
      next: it.next,
      st: 0,
      mode: 1,
    });
    expect(resumeDeleg(host, makeFrame(), false, "v")).toBe(true);
    expect(host.deleg?.st).toBe(1);
    expect(host.suspValue).toBe(pending);
  });

  it("普通恢复：mode 2 next 非对象抛 TypeError", () => {
    const host = makeHost();
    const it = { next: () => 5 };
    host.deleg = makeState({ it, next: it.next, st: 0, mode: 2 });
    expect(() => resumeDeleg(host, makeFrame(), false, "v")).toThrow(
      "iterator next() did not return an object",
    );
  });

  it("普通恢复：mode 2 记录 done 并挂起 value", () => {
    const host = makeHost();
    const it = { next: () => ({ done: true, value: 29 }) };
    host.deleg = makeState({ it, next: it.next, st: 0, mode: 2 });
    expect(resumeDeleg(host, makeFrame(), false, "v")).toBe(true);
    expect(host.deleg?.st).toBe(1);
    expect(host.deleg?.done).toBe(true);
    expect(host.suspValue).toBe(29);
  });
});
