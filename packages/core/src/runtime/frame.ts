/**
 * 环境记录（M4：闭包版）。
 *
 * 每个函数调用拥有一个环境记录，其 cells 对应本函数的参数与局部变量。闭包捕获
 * 定义处的环境；被捕获的绑定通过共享 Cell 读写，从而正确表达共享可变状态。
 */

export interface Cell {
  value: unknown;
  initialized: boolean;
}

export interface EnvironmentRecord {
  parent?: EnvironmentRecord;
  cells: Cell[];
}
