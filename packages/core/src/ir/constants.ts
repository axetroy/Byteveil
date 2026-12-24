/**
 * IR 与 VM 共用的常量表示。
 *
 * `Constant` 是 IR 常量池值的类型；`NO_NAME` 是类构造器函数索引的哨兵值。
 */

/** 常量池可存储的值类型。 */
export type Constant =
  undefined | null | boolean | number | bigint | string | RegExp;

/** 函数索引为“无名称 / 无构造器”时的哨兵值。 */
export const NO_NAME = 0xffffffff;
