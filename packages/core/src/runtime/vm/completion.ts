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
