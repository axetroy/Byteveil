/**
 * 类 / 私有成员特性处理器。
 *
 * 这些 Opcode 仅在源码出现 `class`（尤其继承与私有字段）时才会被编译器发射。
 * 从核心解释器 switch 中拆出后由完整运行时统一装配，
 * 由打包器摇树剔除本模块。
 */

import { buildClass } from "./class.js";
import { addBrand, stPeek, stPop, stPush } from "../../helpers.js";
import {
  checkPrivateBrand,
  hasPrivateField,
  initPrivateField,
  readPrivateField,
  writePrivateField,
} from "./private.js";
import type { OpcodeContext, OpcodeHandler, Value } from "../../types.js";

/**
 * IsConstructor 近似实现：非函数、或带有 VM 非构造器标记（生成器 / 异步函数）
 * 的一律为 false；其余用「代理目标 + construct 陷阱」判定。
 *
 * Proxy 只在目标带 [[Construct]] 时才拥有 [[Construct]]，因此 `new proxy()`
 * 能否成功就等价于目标是否为构造器；代理的 construct 陷阱直接返回对象，
 * 全程不会读取目标的 `prototype`（Reflect.construct 的 newTarget 校验之后会
 * GetPrototypeFromConstructor，反而会触发被投毒的 prototype getter）。
 */
function isConstructor(v: Value): boolean {
  if (typeof v !== "function") return false;
  try {
    // 标记读取也放在 try 里：Proxy 的 get 陷阱可以抛错；同样只看自有属性，
    // 否则把原型链上挂着生成器函数的普通函数误判成不可构造。
    if (
      Object.hasOwn(v, "__byteveilNonConstructor") &&
      (v as { __byteveilNonConstructor?: boolean }).__byteveilNonConstructor ===
        true
    ) {
      return false;
    }
    const probe = new Proxy(v, { construct: () => ({}) });
    new (probe as new () => unknown)();
    return true;
  } catch {
    return false;
  }
}

/** MAKE_CLASS / MAKE_DERIVED_CLASS 的共享实现；noBrand 跳过品牌登记。 */
function makeClassOpcode(
  ctx: OpcodeContext,
  derived: boolean,
  noBrand: boolean,
): void {
  const { rt, frame, reader: r } = ctx;
  const ctor = r.readU32();
  const superCtor = derived ? stPop(frame) : undefined;
  const proto = stPop(frame);
  stPush(
    frame,
    buildClass(
      rt,
      proto,
      ctor,
      superCtor,
      frame.environment,
      frame.brand,
      noBrand,
    ),
  );
}

/** Opcode → 处理器（对应核心解释器 switch 中移除的类相关分支）。 */
export const classFeatureHandlers: Record<number, OpcodeHandler> = {
  // MAKE_CLASS：弹出原型，构造类句柄。
  104: (ctx) => makeClassOpcode(ctx, false, false),
  // MAKE_CLASS_NO_BRAND：类子树无私有名 / super / 动态计算键，跳过品牌登记。
  339: (ctx) => makeClassOpcode(ctx, false, true),
  // MAKE_DERIVED_CLASS：弹出父类与原型，构造派生类句柄。
  106: (ctx) => makeClassOpcode(ctx, true, false),
  // MAKE_DERIVED_CLASS_NO_BRAND：同 MAKE_CLASS_NO_BRAND 的派生类版本。
  340: (ctx) => makeClassOpcode(ctx, true, true),
  // CHECK_CONSTRUCTOR：类继承值必须是构造器或 null，否则抛 TypeError。
  118: (ctx) => {
    const { frame } = ctx;
    const v124 = stPop(frame);
    if (v124 !== null && !isConstructor(v124)) {
      throw new TypeError("Class extends value is not a constructor or null");
    }
  },
  // GET_PRIVATE：读取实例私有字段。
  107: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const pid = r.readOperand();
    const depth = r.readOperand();
    const receiver = stPop(frame);
    stPush(frame, readPrivateField(rt, frame, pid, depth, receiver));
  },
  // SET_PRIVATE：写入实例私有字段。
  108: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const pid = r.readOperand();
    const depth = r.readOperand();
    const value = stPop(frame);
    const receiver = stPop(frame);
    writePrivateField(rt, frame, pid, depth, receiver, value);
  },
  // GET_PRIVATE_STATIC
  109: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const p109 = r.readOperand();
    // 静态私有字段属于声明类：接收者必须是声明类本身。子类（经原型链继承静态
    // 方法）与 Proxy（外部 handler 下 CLASS_META 查不到）都必须抛 TypeError。
    // 静态块 / 类字段初始化不是具名静态方法，允许 C.#x 形式，故按 callee 名放行。
    if (
      frame.brand !== undefined &&
      frame.thisValue !== frame.brand &&
      typeof frame.callee === "function" &&
      frame.callee.name !== ""
    ) {
      throw new TypeError(
        "Byteveil VM: cannot read private static field without the declaring class",
      );
    }
    stPush(frame, rt.privStatic[p109]);
  },
  // INIT_PRIVATE_STATIC：类定义时安装静态私有字段。栈上为 [类对象, 值]，
  // 类对象在类定义的局部绑定里（初始化器里可先 preventExtensions(类)），
  // 无法从运行帧品牌反推，所以由生成代码显式压栈。
  119: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const pid = r.readOperand();
    const value = stPop(frame);
    const owner = stPop(frame);
    if (
      owner !== null &&
      owner !== undefined &&
      (typeof owner === "object" || typeof owner === "function") &&
      !Object.isExtensible(owner)
    ) {
      throw new TypeError(
        "Byteveil VM: cannot add private field to a non-extensible object",
      );
    }
    rt.privStatic[pid] = value;
  },
  // SET_PRIVATE_STATIC
  110: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const p110 = r.readOperand();
    const value = stPop(frame);
    // 静态私有字段同样受 PrivateFieldAdd 的不可扩展检查约束：
    // 初始化表达式里先 preventExtensions(类) 时，写入必须抛 TypeError。
    // 静态字段初始化帧里 thisValue 可能不是类对象，退回帧品牌（类句柄）。
    const owner =
      frame.thisValue !== null &&
      frame.thisValue !== undefined &&
      (typeof frame.thisValue === "object" ||
        typeof frame.thisValue === "function")
        ? frame.thisValue
        : frame.brand;
    if (
      owner !== null &&
      owner !== undefined &&
      (typeof owner === "object" || typeof owner === "function") &&
      !Object.isExtensible(owner)
    ) {
      throw new TypeError(
        "Byteveil VM: cannot add private field to a non-extensible object",
      );
    }
    rt.privStatic[p110] = value;
  },
  // INIT_PRIVATE：初始化实例私有字段槽。
  113: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const pid = r.readOperand();
    r.readOperand(); // depth：字段只由声明类安装，运行时取帧作用域即可
    const value = stPop(frame);
    const receiver = stPop(frame);
    initPrivateField(rt, frame, pid, receiver, value);
  },
  // SET_HANDLE_BRAND：把品牌装到类句柄 / 实例上。
  114: (ctx) => {
    const { frame } = ctx;
    const b114 = stPop(frame);
    const h114 = stPeek(frame);
    h114.brand = b114;
  },
  // INIT_BRAND：把当前帧品牌打到 this 上。
  115: (ctx) => {
    const { frame } = ctx;
    addBrand(frame.thisValue, frame.brand);
  },
  // BRAND_CHECK：校验接收者品牌（st 通过 u16 读取）。
  116: (ctx) => {
    const { frame, reader: r } = ctx;
    const isStatic = r.readOperand() === 1;
    const receiver = stPop(frame);
    checkPrivateBrand(frame.brand, receiver, isStatic);
  },
  // HAS_PRIVATE：`#x in obj` —— 对象不是对象时抛 TypeError，否则返回存在性布尔。
  117: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const pid = r.readOperand();
    const depth = r.readOperand();
    const obj = stPop(frame);
    stPush(frame, hasPrivateField(rt, frame, pid, depth, obj));
  },
  // DEFINE_CLASS_METHOD：栈 [target, key, value] → []。
  // 属性特征由指令固定为不可枚举 / 可写 / 可配置，与原生 class 方法一致；
  // 直接在运行时构造描述符，字节码不再依赖可被改写的全局 Object。
  335: (ctx) => {
    const { frame } = ctx;
    const value = stPop(frame);
    const key = stPop(frame);
    const target = stPop(frame);
    Object.defineProperty(Object(target), key as PropertyKey, {
      value,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  },
  // DEFINE_CLASS_GETTER：栈 [target, key, value] → []，访问器不可枚举 / 可配置。
  336: (ctx) => {
    const { frame } = ctx;
    const value = stPop(frame);
    const key = stPop(frame);
    const target = stPop(frame);
    Object.defineProperty(Object(target), key as PropertyKey, {
      get: value as () => Value,
      enumerable: false,
      configurable: true,
    });
  },
  // DEFINE_CLASS_SETTER：栈 [target, key, value] → []，访问器不可枚举 / 可配置。
  337: (ctx) => {
    const { frame } = ctx;
    const value = stPop(frame);
    const key = stPop(frame);
    const target = stPop(frame);
    Object.defineProperty(Object(target), key as PropertyKey, {
      set: value as (v: Value) => void,
      enumerable: false,
      configurable: true,
    });
  },
  // DEFINE_CLASS_CONSTRUCTOR：栈 [target] → []。
  // 预置 constructor 占位，固定原型上 constructor 最先创建的属性顺序。
  338: (ctx) => {
    const target = stPop(ctx.frame);
    Object.defineProperty(Object(target), "constructor", {
      value: undefined,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  },
};
