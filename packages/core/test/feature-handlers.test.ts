import { describe, expect, it } from "vitest";

import { compile, createRuntime, serialize } from "@byteveil/core";

import { methodsFeatureHandlers } from "../src/runtime/vm/features/methods/handlers.js";
import {
  resourceHandlers,
  resumeDispose,
  RESUME_DISPOSE,
} from "../src/runtime/vm/features/resources/handlers.js";
import { CLASS_META } from "../src/runtime/vm/types.js";
import type { OpcodeContext, VMFrame, Value } from "../src/runtime/vm/types.js";

function makeFrame(overrides: Partial<VMFrame> = {}): VMFrame {
  return {
    stack: [],
    sp: 0,
    environment: [] as unknown as VMFrame["environment"],
    thisValue: undefined,
    strict: false,
    derived: false,
    isArrow: false,
    functionId: 0,
    reader: undefined as unknown as VMFrame["reader"],
    args: [],
    ...overrides,
  };
}

function makeCtx(
  frame: VMFrame,
  readerValue = 0,
  runtime: Record<string, unknown> = {},
): OpcodeContext & { suspended: [number, Value][] } {
  const suspended: [number, Value][] = [];
  const rt = {
    ...runtime,
    globals: {},
    globalReceiver: {},
  };
  return {
    rt: rt as unknown as OpcodeContext["rt"],
    frame,
    reader: {
      readOperand: () => readerValue,
    } as unknown as OpcodeContext["reader"],
    module: {} as OpcodeContext["module"],
    frames: [frame],
    suspended,
    suspend(site: number, value: Value) {
      suspended.push([site, value]);
    },
  };
}

function push(frame: VMFrame, ...values: Value[]): void {
  for (const value of values) frame.stack[frame.sp++] = value;
}

describe("methodsFeatureHandlers", () => {
  it("103：派生构造器 super 访问前抛 ReferenceError", () => {
    const frame = makeFrame({
      derived: true,
      constructResult: undefined,
    });
    expect(() => methodsFeatureHandlers[103]!(makeCtx(frame))).toThrow(
      ReferenceError,
    );
    const okFrame = makeFrame({ derived: true, constructResult: {} });
    expect(() => methodsFeatureHandlers[103]!(makeCtx(okFrame))).not.toThrow();
  });

  it("102：super 属性写入检查派生状态、空基对象与严格只读", () => {
    const derivedFrame = makeFrame({
      derived: true,
      constructResult: undefined,
    });
    push(derivedFrame, {}, "k", 1);
    expect(() => methodsFeatureHandlers[102]!(makeCtx(derivedFrame))).toThrow(
      "super property access before super()",
    );

    for (const badHome of [null, undefined]) {
      const frame = makeFrame();
      push(frame, badHome, "k", 1);
      expect(() => methodsFeatureHandlers[102]!(makeCtx(frame))).toThrow(
        "cannot set super property on null",
      );
    }

    const home: Record<string, unknown> = {};
    const frame = makeFrame({ thisValue: home });
    push(frame, home, "key", 7);
    methodsFeatureHandlers[102]!(makeCtx(frame));
    expect(home.key).toBe(7);

    const readonly = Object.defineProperty({}, "ro", {
      value: 1,
      writable: false,
      configurable: true,
    });
    const strictFrame = makeFrame({
      strict: true,
      thisValue: readonly,
    });
    push(strictFrame, readonly, "ro", 2);
    expect(() => methodsFeatureHandlers[102]!(makeCtx(strictFrame))).toThrow(
      "Cannot assign to read only property",
    );

    const sloppyFrame = makeFrame({ strict: false, thisValue: readonly });
    push(sloppyFrame, readonly, "ro", 3);
    expect(() =>
      methodsFeatureHandlers[102]!(makeCtx(sloppyFrame)),
    ).not.toThrow();
  });

  it("93：LOAD_HOME_OBJECT 按品牌与动态 home 计算基对象", () => {
    const homeObject = { home: true };
    const frame = makeFrame({ homeObject });
    methodsFeatureHandlers[93]!(makeCtx(frame));
    expect(frame.stack[frame.sp - 1]).toBe(homeObject);

    // 品牌为普通对象且原型等于 homeObject 时使用动态基对象。
    const proto = { proto: true };
    const brand = Object.create(proto);
    const frame2 = makeFrame({ homeObject: proto, brand });
    methodsFeatureHandlers[93]!(makeCtx(frame2));
    expect(frame2.stack[frame2.sp - 1]).toBe(Object.getPrototypeOf(brand));

    // 类句柄总是使用品牌原型。
    const classBrand = function () {} as unknown as { prototype: object };
    CLASS_META.set(classBrand, { ctor: 0 });
    const frame3 = makeFrame({
      homeObject: { other: true },
      brand: classBrand,
    });
    methodsFeatureHandlers[93]!(makeCtx(frame3));
    expect(frame3.stack[frame3.sp - 1]).toBe(Object.getPrototypeOf(classBrand));

    // 品牌为空或原始值回退到帧 homeObject。
    const frame4 = makeFrame({ homeObject, brand: 5 });
    methodsFeatureHandlers[93]!(makeCtx(frame4));
    expect(frame4.stack[frame4.sp - 1]).toBe(homeObject);
  });

  it("94：MAKE_METHOD 支持普通 home 与动态 home 标记", () => {
    const calls: unknown[][] = [];
    const dynamicMarker = {};
    const rt = {
      __byteveilDynamicHome: dynamicMarker,
      makeMethod(fnId: number, env: unknown, home: unknown) {
        calls.push([fnId, env, home]);
        return { fnId, home };
      },
    };
    const frame = makeFrame();
    const home = {};
    push(frame, home);
    methodsFeatureHandlers[94]!(makeCtx(frame, 7, rt));
    expect(calls[0]![0]).toBe(7);
    expect(calls[0]![2]).toBe(home);
    expect(frame.stack[frame.sp - 1]).toEqual({ fnId: 7, home });

    const frame2 = makeFrame();
    push(frame2, dynamicMarker);
    methodsFeatureHandlers[94]!(makeCtx(frame2, 8, rt));
    const dynamicHome = calls[1]![2] as (thisArg: unknown) => object;
    const proto = { p: 1 };
    const receiver = Object.create(proto);
    expect(dynamicHome(receiver)).toBe(proto);
    expect(
      (dynamicHome as unknown as Record<string, unknown>).__byteveilDynamicHome,
    ).toBe(true);
  });

  it("313：MAKE_NAMED_METHOD 读取未初始化键绑定时抛 ReferenceError", () => {
    const frame = makeFrame({
      environment: [
        { value: "x", initialized: false },
      ] as unknown as VMFrame["environment"],
    });
    expect(() => methodsFeatureHandlers[313]!(makeCtx(frame))).toThrow(
      ReferenceError,
    );
  });

  it("100：MAKE_ACCESSOR 支持普通与动态 home", () => {
    const calls: unknown[][] = [];
    const dynamicMarker = {};
    const rt = {
      __byteveilDynamicHome: dynamicMarker,
      makeMethod(fnId: number, env: unknown, home: unknown) {
        calls.push([fnId, env, home]);
        return { fnId, home };
      },
    };
    const frame = makeFrame();
    const home = {};
    push(frame, home);
    methodsFeatureHandlers[100]!(makeCtx(frame, 9, rt));
    expect(calls[0]![2]).toBe(home);

    const frame2 = makeFrame();
    push(frame2, dynamicMarker);
    methodsFeatureHandlers[100]!(makeCtx(frame2, 10, rt));
    const dynamicHome = calls[1]![2] as (thisArg: unknown) => object;
    const proto = {};
    const receiver = Object.create(proto);
    expect(dynamicHome(receiver)).toBe(proto);
  });

  it("28：GET_PROTOTYPE 对对象与原始值取原型", () => {
    const frame = makeFrame();
    const obj = {};
    push(frame, obj);
    methodsFeatureHandlers[28]!(makeCtx(frame));
    expect(frame.stack[frame.sp - 1]).toBe(Object.prototype);

    const frame2 = makeFrame();
    push(frame2, 5);
    methodsFeatureHandlers[28]!(makeCtx(frame2));
    expect(frame2.stack[frame2.sp - 1]).toBe(Number.prototype);
  });

  it("99：SUPER_GET 处理空基对象、派生构造器与正常读取", () => {
    for (const badHome of [null, undefined]) {
      const frame = makeFrame();
      push(frame, badHome, "k");
      expect(() => methodsFeatureHandlers[99]!(makeCtx(frame))).toThrow(
        "cannot read super property of null",
      );
    }
    const derivedFrame = makeFrame({
      derived: true,
      constructResult: undefined,
    });
    push(derivedFrame, {}, "k");
    expect(() => methodsFeatureHandlers[99]!(makeCtx(derivedFrame))).toThrow(
      "super property access before super()",
    );

    const proto = {
      marker: 0,
      get value(): number {
        return this.marker;
      },
    };
    const receiver = Object.create(proto);
    receiver.marker = 42;
    const frame = makeFrame({ thisValue: receiver });
    push(frame, proto, "value");
    methodsFeatureHandlers[99]!(makeCtx(frame));
    expect(frame.stack[frame.sp - 1]).toBe(42);
  });

  it("30：DEFINE_FIELD 定义可枚举可写属性，冻结对象抛错", () => {
    const target: Record<string, unknown> = {};
    const frame = makeFrame();
    push(frame, target, "a", 1);
    methodsFeatureHandlers[30]!(makeCtx(frame));
    expect(target.a).toBe(1);
    expect(Object.getOwnPropertyDescriptor(target, "a")).toMatchObject({
      value: 1,
      writable: true,
      enumerable: true,
      configurable: true,
    });

    const frozen = Object.freeze({});
    const frame2 = makeFrame();
    push(frame2, frozen, "b", 2);
    expect(() => methodsFeatureHandlers[30]!(makeCtx(frame2))).toThrow(
      TypeError,
    );
  });

  it("33：SET_PROTOTYPE_LITERAL 仅对象或 null 生效", () => {
    const proto = {};
    const target = {};
    const frame = makeFrame();
    push(frame, target, proto);
    methodsFeatureHandlers[33]!(makeCtx(frame));
    expect(Object.getPrototypeOf(target)).toBe(proto);

    const target2 = {};
    const frame2 = makeFrame();
    push(frame2, target2, null);
    methodsFeatureHandlers[33]!(makeCtx(frame2));
    expect(Object.getPrototypeOf(target2)).toBeNull();

    const target3 = {};
    const frame3 = makeFrame();
    push(frame3, target3, 42);
    methodsFeatureHandlers[33]!(makeCtx(frame3));
    expect(Object.getPrototypeOf(target3)).toBe(Object.prototype);
  });
});

describe("运行时合并分发表", () => {
  it("自定义 featureHandlers 可覆盖特性 Opcode 并收到统一上下文", () => {
    const { module } = compile(
      `function f() { using x = { [Symbol.dispose]() {} }; return 7; }`,
      { functionName: "f", sourceType: "script" },
    );
    let seen = 0;
    let sawReader = false;
    const rt = createRuntime(serialize(module), {
      featureHandlers: {
        130: (ctx) => {
          seen++;
          sawReader = typeof ctx.reader.readOperand === "function";
          resourceHandlers[130]!(ctx);
        },
      },
    });
    expect(rt.call(0, [], undefined)).toBe(7);
    expect(seen).toBe(1);
    expect(sawReader).toBe(true);
  });
});

describe("resourceHandlers（using / await using）", () => {
  const dispose = () => {};
  const asyncDispose = () => Promise.resolve();

  it("130：USING 对 null/undefined 压入 null，原始值抛 TypeError", () => {
    for (const value of [null, undefined]) {
      const frame = makeFrame();
      push(frame, value);
      resourceHandlers[130]!(makeCtx(frame, 0));
      expect(frame.stack[frame.sp - 1]).toBeNull();
    }
    const frame = makeFrame();
    push(frame, 5);
    expect(() => resourceHandlers[130]!(makeCtx(frame, 0))).toThrow(
      "resource must be an object or null/undefined",
    );
  });

  it("130：USING 解析同步 / 异步释放方法并支持回退", () => {
    const resource = {
      [Symbol.dispose]: dispose,
      [Symbol.asyncDispose]: asyncDispose,
    };
    const syncFrame = makeFrame();
    push(syncFrame, resource);
    resourceHandlers[130]!(makeCtx(syncFrame, 0));
    expect(syncFrame.stack[syncFrame.sp - 1]).toBe(dispose);

    const asyncFrame = makeFrame();
    push(asyncFrame, resource);
    resourceHandlers[130]!(makeCtx(asyncFrame, 1));
    expect(asyncFrame.stack[asyncFrame.sp - 1]).toBe(asyncDispose);

    const fallback = { [Symbol.dispose]: dispose };
    const fallbackFrame = makeFrame();
    push(fallbackFrame, fallback);
    resourceHandlers[130]!(makeCtx(fallbackFrame, 1));
    expect(fallbackFrame.stack[fallbackFrame.sp - 1]).toBe(dispose);

    // 函数资源也被接受。
    const fnResource = Object.assign(function () {}, {
      [Symbol.dispose]: dispose,
    });
    const fnFrame = makeFrame();
    push(fnFrame, fnResource);
    resourceHandlers[130]!(makeCtx(fnFrame, 0));
    expect(fnFrame.stack[fnFrame.sp - 1]).toBe(dispose);
  });

  it("130：USING 缺少释放方法时抛 TypeError", () => {
    const syncFrame = makeFrame();
    push(syncFrame, {});
    expect(() => resourceHandlers[130]!(makeCtx(syncFrame, 0))).toThrow(
      "Symbol.dispose",
    );

    const asyncFrame = makeFrame();
    push(asyncFrame, {});
    expect(() => resourceHandlers[130]!(makeCtx(asyncFrame, 1))).toThrow(
      "Symbol.asyncDispose",
    );
  });

  it("131：DISPOSE 处理未登记、空资源与同步调用", () => {
    // dispose 为 undefined：跳过。
    const unregistered = makeFrame();
    push(unregistered, {}, undefined);
    resourceHandlers[131]!(makeCtx(unregistered, 0));
    expect(unregistered.disposeErrors).toBeUndefined();

    // 已登记但无释放方法：同步不挂起，异步挂起一次。
    const nullSync = makeFrame();
    push(nullSync, {}, null);
    resourceHandlers[131]!(makeCtx(nullSync, 0));
    expect(nullSync.disposeErrors).toBeUndefined();

    const nullAsyncCtx = makeCtx(makeFrame(), 1);
    push(nullAsyncCtx.frame, {}, null);
    expect(resourceHandlers[131]!(nullAsyncCtx)).toBe("suspend");
    expect(nullAsyncCtx.suspended).toEqual([[RESUME_DISPOSE, undefined]]);

    // 同步释放函数被调用。
    let called = 0;
    const receiver = {};
    const syncFrame = makeFrame();
    push(syncFrame, receiver, function () {
      called++;
    });
    resourceHandlers[131]!(makeCtx(syncFrame, 0));
    expect(called).toBe(1);
  });

  it("131：异步释放挂起等待结果，释放异常计入 disposeErrors", () => {
    const pending = Promise.resolve();
    const asyncFrame = makeFrame();
    push(asyncFrame, {}, () => pending);
    const ctx = makeCtx(asyncFrame, 1);
    expect(resourceHandlers[131]!(ctx)).toBe("suspend");
    expect(ctx.suspended).toEqual([[RESUME_DISPOSE, pending]]);

    const boom = new Error("dispose failed");
    const throwFrame = makeFrame();
    push(throwFrame, {}, () => {
      throw boom;
    });
    resourceHandlers[131]!(makeCtx(throwFrame, 0));
    expect(throwFrame.disposeErrors).toEqual([boom]);

    const second = new Error("second");
    const throwFrame2 = makeFrame({
      disposeErrors: [new Error("first")],
    });
    push(throwFrame2, {}, () => {
      throw second;
    });
    resourceHandlers[131]!(makeCtx(throwFrame2, 1));
    expect(throwFrame2.disposeErrors).toHaveLength(2);
    expect(throwFrame2.disposeErrors![1]).toBe(second);
  });

  it("132：CHECK_DISPOSE_ERROR 按规范折叠并清空异常列表", () => {
    const cleanFrame = makeFrame();
    expect(() => resourceHandlers[132]!(makeCtx(cleanFrame))).not.toThrow();

    const emptyFrame = makeFrame({ disposeErrors: [] });
    expect(() => resourceHandlers[132]!(makeCtx(emptyFrame))).not.toThrow();
    expect(emptyFrame.disposeErrors).toEqual([]);

    const error = new Error("release failed");
    const frame = makeFrame({ disposeErrors: [error] });
    expect(() => resourceHandlers[132]!(makeCtx(frame))).toThrow(
      "release failed",
    );
    expect(frame.disposeErrors).toBeUndefined();
  });

  it("resumeDispose 在 await 拒绝时追加异常并继续", () => {
    const frame = makeFrame();
    const ctx = makeCtx(frame);
    expect(resumeDispose(ctx, false, undefined)).toBe(false);
    expect(frame.disposeErrors).toBeUndefined();

    const err = new Error("async dispose failed");
    expect(resumeDispose(ctx, true, err)).toBe(false);
    expect(frame.disposeErrors).toEqual([err]);

    const err2 = new Error("second");
    expect(resumeDispose(ctx, true, err2)).toBe(false);
    expect(frame.disposeErrors).toEqual([err, err2]);
  });
});
