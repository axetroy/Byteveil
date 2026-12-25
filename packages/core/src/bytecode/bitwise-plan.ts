/**
 * 位运算链（BITWISE_CHAIN）的计划编码契约。
 *
 * 编译器在编译期把一段纯位运算语句编排成微操作计划，编码为字节串存入常量池；
 * 运行时首次执行该指令时解码为定长数组并缓存。本模块只含数字与解码逻辑，
 * 不引用 ISA 语义层，可以安全进入运行时包。
 *
 * 微操作码分段（数值即编码顺序，解码按分段判断操作数个数）：
 * 0..5    `& | ^ << >> >>>`：栈 [a, b] → [a op b]
 * 6..11   栈顶与常量运算：`stack[top] = stack[top] op constants[a]`
 * 12      PUSH_LOCAL：压入槽位 a 的值（读槽带 TDZ 检查）
 * 13      PUSH_CONST：压入常量 a
 * 14      STORE_LOCAL：弹出栈顶写入槽位 a（带 const / NFE / TDZ 检查）
 * 15..20  两个局部槽直接运算并压入：`values[a] op values[b]`
 * 21..26  局部槽与常量直接运算并压入：`values[a] op constants[b]`
 */

/** 双操作数位运算微操作起点（0..5）。 */
export const PLAN_BINOP_BASE = 0;
/** 栈顶与常量运算微操作起点（6..11）。 */
export const PLAN_BINOP_CONST_BASE = 6;
/** 压入局部槽原值。 */
export const PLAN_PUSH_LOCAL = 12;
/** 压入常量。 */
export const PLAN_PUSH_CONST = 13;
/** 弹出栈顶写入局部槽。 */
export const PLAN_STORE_LOCAL = 14;
/** 两局部槽运算并压入结果的起点（15..20）。 */
export const PLAN_BINOP_LOCALS_BASE = 15;
/** 局部槽与常量运算并压入结果的起点（21..26）。 */
export const PLAN_LOCAL_BINOP_CONST_BASE = 21;

/**
 * 把计划字节串解码为固定步长 3 的扁平数组：`[op, a, b, ...]`。
 *
 * 定长记录让执行循环只有一次 `pc += 3` 与一次 `plan[pc]` 读取；
 * 未用到的操作数补 0。每个操作数编码为 2 字节小端。
 */
export function decodeBitwisePlan(encoded: string): number[] {
  const out: number[] = [];
  const length = encoded.length;
  let i = 0;
  while (i < length) {
    const op = encoded.charCodeAt(i++);
    if (op < PLAN_BINOP_CONST_BASE) {
      out.push(op, 0, 0);
      continue;
    }
    const a = encoded.charCodeAt(i) | (encoded.charCodeAt(i + 1) << 8);
    i += 2;
    if (op < PLAN_BINOP_LOCALS_BASE) {
      out.push(op, a, 0);
      continue;
    }
    const b = encoded.charCodeAt(i) | (encoded.charCodeAt(i + 1) << 8);
    i += 2;
    out.push(op, a, b);
  }
  return out;
}
