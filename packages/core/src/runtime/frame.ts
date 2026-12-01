/**
 * VM 帧（VM Frame）定义。
 *
 * 采用“每帧独立操作数栈 + 局部槽位”的模型：实现简单、便于测试；是否改为
 * 共享栈 + stackBase 应由性能基准决定，而非在设计阶段预设。
 */

import type { BytecodeReader } from "../bytecode/reader.js";

export interface VMFrame {
  /** 当前执行的函数索引。 */
  functionId: number;
  /** 代码读取游标（其 pos 即指令指针 ip，end 为函数代码末尾）。 */
  reader: BytecodeReader;
  /** 局部槽位数组，索引 0..paramCount-1 为形参。 */
  locals: unknown[];
  /** 操作数栈。 */
  stack: unknown[];
  /** 调用时的 this 绑定。 */
  thisValue: unknown;
}
