/**
 * 类 / 私有成员特性处理器。
 *
 * 这些 Opcode 仅在源码出现 `class`（尤其继承与私有字段）时才会被编译器发射。
 * 从核心解释器 switch 中拆出后，未使用类的产物可只打包核心运行时（`byteveil/runtime/core`），
 * 由打包器摇树剔除本模块。
 */

import { buildClass } from "../class.js";
import { addBrand, hasBrand, stPeek, stPop, stPush } from "../helpers.js";
import type { OpcodeHandler, Value } from "../types.js";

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

/** Opcode → 处理器（对应核心解释器 switch 中移除的类相关分支）。 */
export const classFeatureHandlers: Record<number, OpcodeHandler> = {
  // MAKE_CLASS：弹出原型，构造类句柄。
  40: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const mc = r.readU32();
    const proto = stPop(frame);
    stPush(
      frame,
      buildClass(rt, proto, mc, undefined, frame.environment, proto),
    );
  },
  // MAKE_DERIVED_CLASS：弹出父类与原型，构造派生类句柄。
  65: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const c65 = r.readU32();
    const sc65 = stPop(frame);
    const pr65 = stPop(frame);
    stPush(frame, buildClass(rt, pr65, c65, sc65, frame.environment, pr65));
  },
  // CHECK_CONSTRUCTOR：类继承值必须是构造器或 null，否则抛 TypeError。
  106: (ctx) => {
    const { frame } = ctx;
    const v106 = stPop(frame);
    if (v106 !== null && !isConstructor(v106)) {
      throw new TypeError("Class extends value is not a constructor or null");
    }
  },
  // GET_PRIV：读取实例私有字段 / 访问器。
  66: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const p66 = r.readOperand();
    const rec66 = stPop(frame);
    const sl66 = rt.privMap(p66).get(rec66);
    if (sl66 === undefined || !(p66 in sl66)) {
      throw new TypeError(
        "Byteveil VM: cannot read private field without an instance from the declaring class",
      );
    }
    const val66 = sl66[p66];
    // 槽存在即证明该对象是声明类的实例（字段只由 INIT_PRIV 安装），无需再按
    // 当前帧的 brand 校验——嵌套类的方法访问外层私有名时帧 brand 属于嵌套类。
    if (
      val66 &&
      typeof val66 === "object" &&
      "get" in val66 &&
      typeof val66.get === "function"
    ) {
      stPush(frame, val66.get.call(rec66));
    } else {
      stPush(frame, val66);
    }
  },
  // SET_PRIV：写入实例私有字段 / 访问器。
  67: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const p67 = r.readOperand();
    const v67 = stPop(frame);
    const rec67 = stPop(frame);
    const m67 = rt.privMap(p67);
    const sl67 = m67.get(rec67);
    if (sl67 === undefined || !(p67 in sl67)) {
      throw new TypeError(
        "Byteveil VM: cannot set private field without an instance from the declaring class",
      );
    }
    const cur67 = sl67[p67];
    if (
      cur67 &&
      typeof cur67 === "object" &&
      "set" in cur67 &&
      typeof cur67.set === "function"
    ) {
      cur67.set.call(rec67, v67);
    } else {
      sl67[p67] = v67;
    }
  },
  // GET_PRIV_STATIC
  68: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const p68 = r.readOperand();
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
    stPush(frame, rt.privStatic[p68]);
  },
  // SET_PRIV_STATIC
  69: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const p69 = r.readOperand();
    rt.privStatic[p69] = stPop(frame);
  },
  // INIT_PRIV：初始化实例私有字段槽。
  86: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const p86 = r.readOperand();
    const v86 = stPop(frame);
    const rec86 = stPop(frame);
    const m86 = rt.privMap(p86);
    let sl86 = m86.get(rec86);
    if (sl86 !== undefined && p86 in sl86) {
      throw new TypeError("Byteveil VM: cannot initialize private field twice");
    }
    if (sl86 === undefined) {
      sl86 = {};
      m86.set(rec86, sl86);
    }
    sl86[p86] = v86;
  },
  // SET_HANDLE_BRAND：把品牌装到类句柄 / 实例上。
  90: (ctx) => {
    const { frame } = ctx;
    const b90 = stPop(frame);
    const h90 = stPeek(frame);
    h90.brand = b90;
  },
  // INIT_BRAND：把当前帧品牌打到 this 上。
  91: (ctx) => {
    const { frame } = ctx;
    addBrand(frame.thisValue, frame.brand);
  },
  // BRAND_CHECK：校验接收者品牌（st 通过 u16 读取）。
  92: (ctx) => {
    const { frame, reader: r } = ctx;
    const st92 = r.readOperand() === 1;
    const r92 = stPop(frame);
    const bd92 = frame.brand;
    if (bd92 !== undefined) {
      const ex92 =
        typeof bd92 === "function"
          ? st92
            ? bd92
            : bd92.prototype
          : st92
            ? bd92.constructor
            : bd92;
      if (!hasBrand(r92, ex92)) {
        throw new TypeError(
          "Byteveil VM: cannot access private member on non-instance",
        );
      }
    }
  },
  // HAS_PRIV：`#x in obj` —— 对象不是对象时抛 TypeError，否则返回存在性布尔。
  100: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const privId = r.readOperand();
    const obj = stPop(frame);
    if (
      obj === null ||
      (typeof obj !== "object" && typeof obj !== "function")
    ) {
      throw new TypeError(
        "Byteveil VM: cannot use 'in' operator to search for private name in non-object",
      );
    }
    const slot = rt.privMap(privId).get(obj);
    let present = slot !== undefined && privId in slot;
    if (!present && frame.brand !== undefined) {
      const expected =
        typeof frame.brand === "function" ? frame.brand.prototype : frame.brand;
      present = hasBrand(obj, expected);
    }
    stPush(frame, present);
  },
};
