/**
 * 生成器 `.return()` 完成的内部信号。
 *
 * 驱动层把它作为宿主 generator 的 resume 值送入；VM 在挂起点识别后将它抛出，
 * 于是沿现有异常表传播：catch 块跳过它，finally / 迭代器关闭块捕获并执行内联
 * 的清理代码，最后把信号交还驱动层转成 `{ value, done: true }`。
 *
 * 单独成模块是为了让迭代器特性处理器也能识别它：以 return 完成关闭迭代器时，
 * 关闭过程自身的错误必须传播出去（throw 完成时才吞掉）。
 */
import type { Value } from "./types.js";

export class ReturnSignal {
  constructor(readonly value: Value) {}
}

/**
 * 派生构造器以非 undefined 原始值完成时的标记键。
 *
 * 规范要求该 TypeError 由 [[Construct]] 在构造器体**正常完成后**抛出，因此不能被
 * 构造器体内的 try/catch 捕获。RETURN 不直接抛错，而是返回带标记的对象，交由构造
 * 边界处理。
 *
 * 用 `Symbol.for`（全局注册表）而非模块级类：运行时可能被打包器与编译器分别
 * 实例化，`instanceof` 跨实例会失效，而全局 Symbol 不会。
 */
export const DERIVED_RETURN = Symbol.for("byteveil.derivedReturn");

/** 构造派生构造器越界返回的标记对象。 */
export function makeDerivedReturn(): object {
  return { [DERIVED_RETURN]: true };
}

/** 判断值是否为派生构造器越界返回标记。 */
export function isDerivedReturn(v: unknown): boolean {
  // 用 hasOwnProperty 而不是直接读 Symbol 属性：构造器可能返回 Proxy，
  // 读取属性会触发用户的 get 陷阱（Test262 会断言只读到方法名）。
  return (
    typeof v === "object" &&
    v !== null &&
    Object.prototype.hasOwnProperty.call(v, DERIVED_RETURN)
  );
}
