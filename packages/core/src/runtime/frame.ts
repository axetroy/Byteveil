/**
 * 环境记录（M4：闭包版）。
 *
 * 每个函数调用拥有一个环境记录，其 cells 对应本函数的参数与局部变量。闭包捕获
 * 定义处的环境；被捕获的绑定通过共享 Cell 读写，从而正确表达共享可变状态。
 */

export interface Cell {
  value: unknown;
  initialized: boolean;
  /** 不可变绑定（如类名内部绑定）：再次写入抛 TypeError。 */
  constant?: boolean;
  /** let/const/class 绑定：初始化前读写都抛 ReferenceError（TDZ）。 */
  tdz?: boolean;
  /** 命名函数表达式名称绑定：赋值严格抛 TypeError，非严格静默忽略。 */
  fnNameBinding?: boolean;
}

export interface EnvironmentRecord {
  parent?: EnvironmentRecord;
  cells: Cell[];
}
