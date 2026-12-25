/**
 * VM 高频异常的集中出口。
 *
 * 解释器内联分支里存在大量重复的语义错误抛点（TDZ、常量赋值、栈下溢等）。
 * 收敛成直接抛出的 `never` 函数后，抛出的仍是原生 JS 错误类型与原有消息，
 * 同时避免 esbuild 打包时在每个调用点重复保留同一段字符串字面量。
 *
 * 不在此处定义自定义错误子类：语义错误必须保持原生类型以满足差分测试与
 * Test262；内部诊断错误也沿用现有的 `Error` / `BytecodeFormatError`。
 */

/** 绑定尚未初始化（TDZ）时被读写。 */
export function throwTdzError(): never {
  throw new ReferenceError(
    "Byteveil VM: cannot access binding before initialization",
  );
}

/** 对 const 或命名函数表达式名称绑定赋值。 */
export function throwConstAssignError(): never {
  throw new TypeError("Assignment to constant variable");
}

/** 操作数栈下溢：通常意味着字节码与运行时版本不匹配。 */
export function throwStackUnderflowError(): never {
  throw new Error("Byteveil VM: operand stack underflow");
}

/** 全局名索引越界：字节码格式非法或被截断。 */
export function throwInvalidGlobalNameError(): never {
  throw new Error("invalid global name index");
}
