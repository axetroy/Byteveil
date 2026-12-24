import { describe, expect, it } from "vitest";

import type { BytecodeModule } from "../src/bytecode/container.js";
import { EnvironmentRecord, type Cell } from "../src/runtime/frame.js";
import {
  addBrand,
  bindThis,
  brands,
  callHost,
  copyArgs,
  createOperandStack,
  findHandler,
  foldDisposeErrors,
  forInKeys,
  getPrivateMember,
  hasBrand,
  isAsync,
  isClassHandle,
  isGenerator,
  isHandle,
  makeArgumentsObject,
  readPrivateElementFromBrand,
  resolveCell,
  stPeek,
  stPop,
  stPush,
  stPush2,
  stTakeTop,
  stTakeTopArray,
  toIterableArgs,
  toNumeric,
  toPropertyKey,
} from "../src/runtime/vm/helpers.js";
import { CLASS_META } from "../src/runtime/vm/types.js";
import type { VMFrame } from "../src/runtime/vm/types.js";

function makeFrame(overrides: Partial<VMFrame> = {}): VMFrame {
  return {
    stack: createOperandStack(),
    sp: 0,
    ...overrides,
  } as unknown as VMFrame;
}

describe("栈操作辅助", () => {
  it("stPush2 一次压入两个值，stPop 弹出并检查下溢", () => {
    const frame = makeFrame();
    stPush2(frame, 1, 2);
    expect(frame.sp).toBe(2);
    expect(frame.stack).toEqual([1, 2]);
    expect(stPop(frame)).toBe(2);
    expect(stPeek(frame)).toBe(1);
    expect(stPop(frame)).toBe(1);
    expect(stPeek(frame)).toBeUndefined();
    expect(() => stPop(frame)).toThrow("operand stack underflow");
  });

  it("stTakeTop 支持 0..4 与 >4 且检查下溢", () => {
    const frame = makeFrame();
    for (let i = 0; i < 7; i++) stPush(frame, i);
    expect(stTakeTop(frame, 5)).toEqual([2, 3, 4, 5, 6]);
    expect(stTakeTop(frame, 0)).toEqual([]);
    stPush(frame, 9);
    expect(stTakeTop(frame, 2)).toEqual([1, 9]);
    expect(stTakeTop(frame, 1)).toEqual([0]);
    expect(() => stTakeTop(frame, 1)).toThrow("operand stack underflow");
  });

  it("stTakeTopArray 对 >4 的结果恢复 Array.prototype", () => {
    const frame = makeFrame();
    for (let i = 0; i < 6; i++) stPush(frame, i);
    const out = stTakeTopArray(frame, 6);
    expect(out).toEqual([0, 1, 2, 3, 4, 5]);
    expect(Object.getPrototypeOf(out)).toBe(Array.prototype);

    for (let i = 0; i < 2; i++) stPush(frame, i);
    const small = stTakeTopArray(frame, 2);
    expect(small).toEqual([0, 1]);
  });

  it("toIterableArgs 返回真实数组副本", () => {
    const args = [1, 2, 3];
    const copy = toIterableArgs(args);
    expect(Array.isArray(copy)).toBe(true);
    expect(copy).toEqual(args);
    expect(copy).not.toBe(args);
  });
});

describe("copyArgs", () => {
  it("null / undefined 返回空数组", () => {
    expect(copyArgs(null)).toEqual([]);
    expect(copyArgs(undefined)).toEqual([]);
  });

  it("0..4 个元素按字面量分支复制", () => {
    expect(copyArgs({ length: 0 })).toEqual([]);
    expect(copyArgs({ 0: "a", length: 1 })).toEqual(["a"]);
    expect(copyArgs({ 0: "a", 1: "b", length: 2 })).toEqual(["a", "b"]);
    expect(copyArgs({ 0: "a", 1: "b", 2: "c", length: 3 })).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(copyArgs({ 0: "a", 1: "b", 2: "c", 3: "d", length: 4 })).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  it(">4 个元素逐槽 defineProperty 复制", () => {
    const source = { 0: "a", 1: "b", 2: "c", 3: "d", 4: "e", length: 5 };
    expect(copyArgs(source)).toEqual(["a", "b", "c", "d", "e"]);
    // 非数组对象带 length 同样适用；length 为 0 时返回空数组。
    expect(copyArgs({ 0: "x", length: 0 })).toEqual([]);
  });
});

describe("makeArgumentsObject", () => {
  it("非严格无映射：普通对象带 arguments 语义", () => {
    const args = makeArgumentsObject(["a", "b"], false) as Record<
      string,
      unknown
    >;
    expect(args[0]).toBe("a");
    expect(args[1]).toBe("b");
    expect(args.length).toBe(2);
    expect(Object.prototype.toString.call(args)).toBe("[object Arguments]");
    expect(typeof args.callee).toBe("function");
  });

  it("非严格无映射：入参 callee 为函数时安装 caller / arguments", () => {
    const fn = function sample() {};
    const args = makeArgumentsObject([1], false, undefined, fn) as {
      callee?: unknown;
    };
    expect(args.callee).toBe(fn);
    expect(Object.hasOwn(fn, "caller")).toBe(true);
    expect(Object.hasOwn(fn, "arguments")).toBe(true);
    // 已存在的自有属性不重复定义
    makeArgumentsObject([1], false, undefined, fn);
    expect(Object.hasOwn(fn, "caller")).toBe(true);
  });

  it("非严格无映射：原始值 callee 不安装属性", () => {
    const args = makeArgumentsObject([1], false, undefined, 42) as {
      callee?: unknown;
    };
    expect(args.callee).toBe(42);
    const argsNull = makeArgumentsObject([1], false, undefined, null) as {
      callee?: unknown;
    };
    // null / undefined 回退到占位函数。
    expect(typeof argsNull.callee).toBe("function");
  });

  it("严格模式：callee 访问器抛 TypeError", () => {
    const args = makeArgumentsObject([1, 2], true) as Record<string, unknown>;
    expect(args[0]).toBe(1);
    expect(() => args.callee).toThrow(TypeError);
    expect(() => {
      args.callee = 1;
    }).toThrow(TypeError);
    expect(() => makeArgumentsObject([1], true).valueOf).not.toThrow();
  });

  it("映射参数：读写与 Proxy 陷阱保持与单元格同步", () => {
    const cells: Cell[] = [
      { value: 1, initialized: true },
      { value: 2, initialized: true },
    ];
    const proxy = makeArgumentsObject(
      [1, 2],
      false,
      cells,
      function f() {},
    ) as unknown as Record<string, unknown>;
    expect(proxy[0]).toBe(1);
    cells[0]!.value = 10;
    expect(proxy[0]).toBe(10);

    // set 陷阱：映射索引写回单元格，非索引属性直接反射。
    proxy[0] = 11;
    expect(cells[0]!.value).toBe(11);
    proxy.extra = "e";
    expect(proxy.extra).toBe("e");
    // 非索引字符串（非规范数组索引）走 Reflect 分支。
    proxy["01"] = "leading";
    expect(proxy["01"]).toBe("leading");
    proxy["1.5"] = "fraction";
    expect(proxy["1.5"]).toBe("fraction");

    // 非映射索引写入。
    cells[1]!.value = 20;
    expect(proxy[1]).toBe(20);
  });

  it("映射参数：defineProperty 同步值、移除映射并处理访问器", () => {
    const cells: Cell[] = [
      { value: 1, initialized: true },
      { value: 2, initialized: true },
    ];
    const proxy = makeArgumentsObject(
      [1, 2],
      false,
      cells,
      function f() {},
    ) as unknown as Record<string, unknown>;

    // 带 value 的定义同步到单元格且保持映射（writable 仍为 true）。
    Object.defineProperty(proxy, "0", { value: 5, configurable: true });
    expect(cells[0]!.value).toBe(5);
    expect(proxy[0]).toBe(5);

    // 不提供 value 且 writable: false：先把单元格当前值写入目标，再移除映射。
    const proxy2 = makeArgumentsObject(
      [1, 2],
      false,
      cells,
      function g() {},
    ) as unknown as Record<string, unknown>;
    cells[0]!.value = 7;
    Object.defineProperty(proxy2, "0", { writable: false });
    expect(proxy2[0]).toBe(7);
    cells[0]!.value = 8;
    expect(proxy2[0]).toBe(7);

    // 定义为访问器：映射被删除，后续读取走访问器。
    const cells3: Cell[] = [{ value: 3, initialized: true }];
    const proxy3 = makeArgumentsObject(
      [3],
      false,
      cells3,
      function h() {},
    ) as unknown as Record<string, unknown>;
    Object.defineProperty(proxy3, "0", {
      get() {
        return 99;
      },
      configurable: true,
    });
    expect(proxy3[0]).toBe(99);
    cells3[0]!.value = 4;
    expect(proxy3[0]).toBe(99);

    // 非映射属性 normal define。
    Object.defineProperty(proxy3, "loose", { value: 1, configurable: true });
    expect(proxy3.loose).toBe(1);
  });

  it("映射参数：deleteProperty / 描述符 / has / ownKeys 等陷阱", () => {
    const cells: Cell[] = [
      { value: 1, initialized: true },
      { value: 2, initialized: true },
    ];
    const proxy = makeArgumentsObject(
      [1, 2],
      false,
      cells,
      function f() {},
    ) as unknown as Record<string, unknown>;

    // 非数组索引键（负数 / 上界 / 小数 / Symbol）不参与映射。
    expect(Reflect.get(proxy, "-1")).toBeUndefined();
    expect(Reflect.get(proxy, "4294967295")).toBeUndefined();
    expect(Reflect.get(proxy, "1.5")).toBeUndefined();
    expect(Reflect.get(proxy, Symbol("probe"))).toBeUndefined();
    // 非数组索引键（负数 / 上界 / 小数 / Symbol）不参与映射。
    expect(Reflect.get(proxy, "-1")).toBeUndefined();
    expect(Reflect.get(proxy, "4294967295")).toBeUndefined();
    expect(Reflect.get(proxy, "1.5")).toBeUndefined();
    expect(Reflect.get(proxy, Symbol("probe"))).toBeUndefined();
    expect("0" in proxy).toBe(true);
    expect(Reflect.ownKeys(proxy)).toContain("0");
    expect(Reflect.getOwnPropertyDescriptor(proxy, "0")).toMatchObject({
      value: 1,
    });
    cells[0]!.value = 6;
    expect(Reflect.getOwnPropertyDescriptor(proxy, "0")).toMatchObject({
      value: 6,
    });
    expect(Reflect.getOwnPropertyDescriptor(proxy, "missing")).toBeUndefined();

    // 删除映射索引后不再同步。
    expect(Reflect.deleteProperty(proxy, "0")).toBe(true);
    cells[0]!.value = 8;
    expect(proxy[0]).toBeUndefined();
    expect(Reflect.getOwnPropertyDescriptor(proxy, "0")).toBeUndefined();
    expect(Reflect.deleteProperty(proxy, "missing")).toBe(true);
  });

  it("映射参数：原型与可扩展性代理转发", () => {
    const cells: Cell[] = [{ value: 1, initialized: true }];
    const proxy = makeArgumentsObject(
      [1],
      false,
      cells,
      function f() {},
    ) as unknown as Record<string, unknown>;

    const proto = { marker: true };
    expect(Reflect.setPrototypeOf(proxy, proto)).toBe(true);
    expect(Reflect.getPrototypeOf(proxy)).toBe(proto);
    expect(Reflect.isExtensible(proxy)).toBe(true);
    expect(Reflect.preventExtensions(proxy)).toBe(true);
    expect(Reflect.isExtensible(proxy)).toBe(false);
  });
});

describe("forInKeys 与属性键转换", () => {
  it("forInKeys 跳过 null / undefined 并按原型链去重", () => {
    expect(forInKeys(null)).toEqual([]);
    expect(forInKeys(undefined)).toEqual([]);
    const proto = { a: 1, shadow: 1 };
    Object.defineProperty(proto, "hidden", {
      value: 1,
      enumerable: false,
    });
    const obj = Object.create(proto) as Record<string, unknown>;
    Object.defineProperty(obj, "a", { value: 2, enumerable: false });
    obj.shadow = 2;
    obj.own = 3;
    const keys = forInKeys(obj);
    expect(keys).toContain("own");
    expect(keys).toContain("shadow");
    // 被自身不可枚举属性遮蔽的键不会从原型链重新出现。
    expect(keys).not.toContain("a");
    expect(keys).not.toContain("hidden");
  });

  it("toPropertyKey 保留 Symbol 并转换对象 / 原始值", () => {
    const sym = Symbol("s");
    expect(toPropertyKey(sym)).toBe(sym);
    expect(toPropertyKey(1)).toBe("1");
    expect(
      toPropertyKey({
        toString() {
          return "custom";
        },
      }),
    ).toBe("custom");
  });
});

describe("toNumeric", () => {
  it("保留 bigint，其余按 ToNumber 转换", () => {
    expect(toNumeric(5n)).toBe(5n);
    expect(toNumeric("12")).toBe(12);
    expect(toNumeric(null)).toBe(0);
    expect(toNumeric(3.5)).toBe(3.5);
  });

  it("对象优先 Symbol.toPrimitive", () => {
    expect(
      toNumeric({
        [Symbol.toPrimitive](hint: string) {
          expect(hint).toBe("number");
          return 7;
        },
      }),
    ).toBe(7);
    expect(
      toNumeric({
        [Symbol.toPrimitive]() {
          return 3n;
        },
      }),
    ).toBe(3n);
  });

  it("Symbol.toPrimitive 不可调用时抛 TypeError（GetMethod 语义）", () => {
    expect(() =>
      toNumeric({
        [Symbol.toPrimitive]: 1,
        valueOf() {
          return 5;
        },
      }),
    ).toThrow("Symbol.toPrimitive is not a function");
  });

  it("Symbol.toPrimitive 返回对象时抛 TypeError", () => {
    expect(() =>
      toNumeric({
        [Symbol.toPrimitive]() {
          return {};
        },
      }),
    ).toThrow("Cannot convert object to primitive value");
  });

  it("无 Symbol.toPrimitive 时按 valueOf / toString 顺序", () => {
    expect(
      toNumeric({
        valueOf() {
          return 5;
        },
      }),
    ).toBe(5);
    expect(
      toNumeric({
        valueOf() {
          return {};
        },
        toString() {
          return "6";
        },
      }),
    ).toBe(6);
  });

  it("valueOf / toString 均无法得到原始值时抛 TypeError", () => {
    expect(() =>
      toNumeric({
        valueOf() {
          return {};
        },
        toString() {
          return {};
        },
      }),
    ).toThrow("Cannot convert object to primitive value");
    expect(Number.isNaN(toNumeric({}))).toBe(true);
  });
});

describe("私有成员读取", () => {
  it("getPrivateMember 支持数据属性、getter 与原型链", () => {
    const obj = {
      own: 1,
      get computed() {
        return 2;
      },
      set onlySetter(_v: unknown) {},
    };
    expect(getPrivateMember(obj, "own")).toBe(1);
    expect(getPrivateMember(obj, "computed")).toBe(2);
    expect(getPrivateMember(obj, "onlySetter")).toBeUndefined();
    const child = Object.create(obj);
    expect(getPrivateMember(child, "own")).toBe(1);
    expect(() => getPrivateMember(child, "missing")).toThrow(TypeError);
  });

  it("readPrivateElementFromBrand 处理空品牌与基本类型品牌", () => {
    expect(readPrivateElementFromBrand(undefined, {}, "k")).toEqual({
      found: false,
    });
    expect(readPrivateElementFromBrand(null, {}, "k")).toEqual({
      found: false,
    });
    expect(readPrivateElementFromBrand(5, {}, "k")).toEqual({ found: false });
  });

  it("readPrivateElementFromBrand 从函数品牌及原型定位", () => {
    const brand = function Brand() {} as unknown as {
      prototype: Record<string, unknown>;
    };
    brand.prototype = { protoKey: 2 };
    const receiver: Record<string, unknown> = {};
    addBrand(receiver, brand);
    (brand as unknown as Record<string, unknown>).ownKey = 1;

    expect(readPrivateElementFromBrand(brand, receiver, "ownKey")).toEqual({
      found: true,
      value: 1,
    });
    // 接收者缺少品牌时返回未找到。
    expect(readPrivateElementFromBrand(brand, {}, "ownKey")).toEqual({
      found: false,
    });

    // 原型上的私有元素要求接收者持有原型品牌。
    expect(readPrivateElementFromBrand(brand, receiver, "protoKey")).toEqual({
      found: false,
    });
    addBrand(receiver, brand.prototype);
    expect(readPrivateElementFromBrand(brand, receiver, "protoKey")).toEqual({
      found: true,
      value: 2,
    });
  });

  it("readPrivateElementFromBrand 处理 getter 与无 getter 的访问器", () => {
    const brand = {};
    const receiver = {};
    addBrand(receiver, brand);
    Object.defineProperty(brand, "getter", {
      get() {
        return 10;
      },
      configurable: true,
    });
    Object.defineProperty(brand, "setterOnly", {
      set() {},
      configurable: true,
    });
    expect(readPrivateElementFromBrand(brand, receiver, "getter")).toEqual({
      found: true,
      value: 10,
    });
    expect(readPrivateElementFromBrand(brand, receiver, "setterOnly")).toEqual({
      found: true,
      value: undefined,
    });

    // 函数品牌但 prototype 为 undefined 时只检查自身。
    const fnBrand = function B() {} as unknown as {
      prototype?: unknown;
    };
    fnBrand.prototype = undefined;
    const r2 = {};
    addBrand(r2, fnBrand);
    expect(readPrivateElementFromBrand(fnBrand, r2, "missing")).toEqual({
      found: false,
    });
  });
});

describe("句柄、品牌与类句柄判定", () => {
  it("isHandle 仅识别自有 __byteveilVM 标记", () => {
    const handle = { __byteveilVM: true, functionId: 0, length: 0, name: "" };
    expect(isHandle(handle)).toBe(true);
    expect(isHandle(Object.create(handle))).toBe(false);
    expect(isHandle({ __byteveilVM: false })).toBe(false);
    expect(isHandle(null)).toBe(false);
    expect(isHandle(1)).toBe(false);
  });

  it("hasBrand / addBrand 覆盖空值、重复品牌与不可扩展对象", () => {
    expect(hasBrand(null, {})).toBe(false);
    expect(hasBrand(1, {})).toBe(false);
    expect(hasBrand({}, undefined)).toBe(true);

    const target: Record<string, unknown> = {};
    const brand = {};
    addBrand(target, undefined);
    addBrand(1, brand);
    addBrand(target, brand);
    expect(hasBrand(target, brand)).toBe(true);
    expect(hasBrand(target, {})).toBe(false);
    expect(brands.get(target)).toEqual([brand]);
    expect(() => addBrand(target, brand)).toThrow("already installed");

    // 品牌上没有私有元素时，不可扩展对象也可以登记。
    const frozen = Object.preventExtensions({});
    addBrand(frozen, brand);
    expect(hasBrand(frozen, brand)).toBe(true);

    // 品牌自身带 __bvP 键时，不可扩展对象拒绝登记。
    const privateBrand = { __bvP0: 1 };
    const nonExtensible = Object.preventExtensions({});
    expect(() => addBrand(nonExtensible, privateBrand)).toThrow(
      "non-extensible object",
    );
    // 缓存命中路径：同一品牌再次检查仍按带私有元素处理。
    expect(() => addBrand(Object.preventExtensions({}), privateBrand)).toThrow(
      "non-extensible object",
    );
  });

  it("isClassHandle 依据 CLASS_META 判定", () => {
    expect(isClassHandle(null)).toBe(false);
    expect(isClassHandle(1)).toBe(false);
    expect(isClassHandle({})).toBe(false);
    const handle = function C() {} as unknown as { prototype: object };
    CLASS_META.set(handle, { ctor: 0 });
    expect(isClassHandle(handle)).toBe(true);
  });

  it("callHost 对非函数抛 TypeError，函数直接调用", () => {
    expect(() => callHost(1, undefined, [])).toThrow(TypeError);
    const fn = function (this: unknown, x: number) {
      return [this, x];
    };
    const thisArg = {};
    expect(callHost(fn, thisArg, [3])).toEqual([thisArg, 3]);
  });
});

describe("resolveCell", () => {
  it("环境深度越界抛错", () => {
    const env = new EnvironmentRecord(undefined, 1);
    const frame = makeFrame({ environment: env });
    expect(() => resolveCell(frame, 1, 0)).toThrow(
      "environment depth out of range",
    );
  });

  it("槽位越界抛错，正常槽位返回单元格", () => {
    const env = new EnvironmentRecord(undefined, 1);
    const cell: Cell = { value: 5, initialized: true };
    env[0] = cell;
    const frame = makeFrame({ environment: env });
    expect(resolveCell(frame, 0, 0)).toBe(cell);
    expect(() => resolveCell(frame, 0, 3)).toThrow("cell index out of range");
  });
});

describe("findHandler", () => {
  const module = {
    exceptions: [
      { start: 10, end: 20, handler: 0, kind: "catch", functionId: 1 },
      { start: 15, end: 30, handler: 1, kind: "finally", functionId: 1 },
      { start: 0, end: 10, handler: 2, kind: "finally", functionId: 2 },
    ],
  } as unknown as BytecodeModule;

  it("按函数分桶匹配区间与 kind", () => {
    expect(findHandler(module, 1, 12)).toMatchObject({ handler: 0 });
    expect(findHandler(module, 1, 16)).toMatchObject({ handler: 0 });
    expect(findHandler(module, 1, 16, true)).toMatchObject({ handler: 1 });
    expect(findHandler(module, 1, 12, true)).toBeUndefined();
    expect(findHandler(module, 2, 5)).toMatchObject({ handler: 2 });
  });

  it("无匹配或函数无异常桶时返回 undefined", () => {
    expect(findHandler(module, 1, 100)).toBeUndefined();
    expect(findHandler(module, 99, 12)).toBeUndefined();
  });
});

describe("其余运行时小工具", () => {
  it("bindThis 处理严格标志、空值与原始值装箱", () => {
    const globals = {};
    const strictFn = function () {};
    expect(bindThis(2, undefined, globals)).toBeUndefined();
    expect(bindThis(0, undefined, globals)).toBe(globals);
    expect(bindThis(0, null, globals)).toBe(globals);
    expect(bindThis(0, 5, globals)).toBeInstanceOf(Number);
    expect(bindThis(0, strictFn, globals)).toBe(strictFn);
  });

  it("isAsync / isGenerator 读取函数标志位", () => {
    const module = {
      functions: [{ flags: 1 }, { flags: 4 }, { flags: 0 }],
    } as unknown as BytecodeModule;
    expect(isAsync(module, 0)).toBe(true);
    expect(isAsync(module, 1)).toBe(false);
    expect(isAsync(module, 9)).toBe(false);
    expect(isGenerator(module, 1)).toBe(true);
    expect(isGenerator(module, 0)).toBe(false);
    expect(isGenerator(module, 9)).toBe(false);
  });

  it("foldDisposeErrors 按 SuppressedError 链折叠", () => {
    class FakeSuppressedError extends Error {
      constructor(
        public error: unknown,
        public suppressed: unknown,
      ) {
        super("suppressed");
      }
    }
    const globals = { SuppressedError: FakeSuppressedError };
    const e1 = new Error("e1");
    const e2 = new Error("e2");
    expect(foldDisposeErrors(globals, undefined, [])).toBeUndefined();
    expect(foldDisposeErrors(globals, undefined, [e1, e2])).toMatchObject({
      error: e2,
      suppressed: e1,
    });
    expect(foldDisposeErrors({}, undefined, [e1, e2])).toBe(e1);
    const completion = new Error("body");
    expect(foldDisposeErrors({}, completion, [e1])).toBe(completion);
    expect(foldDisposeErrors(globals, completion, [e1])).toMatchObject({
      error: e1,
      suppressed: completion,
    });
  });
});
