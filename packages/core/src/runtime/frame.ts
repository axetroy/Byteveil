/**
 * VM 帧与环境记录（M4：闭包版）。
 *
 * 每个函数调用拥有一个环境记录，其 cells 对应本函数的参数与局部变量。闭包捕获
 * 定义处的环境；被捕获的绑定通过共享 Cell 读写，从而正确表达共享可变状态。
 */

import type { BytecodeReader } from "../bytecode/reader.js";

export interface Cell {
  value: unknown;
  initialized: boolean;
}

export interface EnvironmentRecord {
  parent?: EnvironmentRecord;
  cells: Cell[];
}

export interface VMFrame {
  functionId: number;
  reader: BytecodeReader;
  environment: EnvironmentRecord;
  stack: unknown[];
  thisValue: unknown;
  /** 方法定义处的 home 对象（父原型 / 父构造），供 `super` 解析。 */
  homeObject?: object;
  /** 本次调用的完整实参数组（供 rest 参数收集）。 */
  args: unknown[];
  /** 若本帧由 `new` 构造调用建立，则记录待返回的实例。 */
  constructResult?: unknown;
  /** 本帧的 new.target：构造调用为类 / 函数句柄，普通调用为 undefined。 */
  newTarget?: unknown;
  /** 本帧是否为派生类构造器（super() 之前 this 处于 TDZ）。 */
  derived?: boolean;
  /** 本帧是否为箭头函数（词法 this / arguments，向上取外层帧）。 */
  isArrow?: boolean;
  /** 本帧是否为严格模式：严格赋值失败（Reflect.set 返回 false）须抛 TypeError。 */
  strict?: boolean;
  /** 本帧的 arguments 对象（惰性创建并缓存，保证同一帧内引用稳定）。 */
  argumentsObject?: unknown[];
  /**
   * 私有品牌：类方法 / 构造器所属类定义求值期的原型（实例）或类句柄（静态），
   * 用于 PrivateBrandCheck。每次 class 求值都不同，从而区分多次求值。
   */
  brand?: unknown;
  /** 生成器 prologue 暂停点：reader.pos 到达此值时生成器暂停（不弹帧）。 */
  pauseAt?: number;
}
