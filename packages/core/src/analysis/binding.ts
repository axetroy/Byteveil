/**
 * 绑定（Binding）与作用域标识的类型定义。
 *
 * 标识符引用必须解析到 BindingId。M4 起引入“环境单元（Cell）”模型：每个函数
 * 调用拥有一个环境记录，其 cells 对应本函数的参数与局部变量；被嵌套函数捕获
 * 的绑定通过共享 Cell 读写，从而正确表达闭包的共享可变状态。
 */

export type BindingId = number;

/** 命名函数表达式（NFE）名称绑定的 BindingId 集合。 */
export const fnNameBindingIds = new Set<BindingId>();
export type ScopeId = number;

export type BindingKind = "var" | "let" | "const" | "parameter" | "function";

export interface Binding {
  readonly id: BindingId;
  readonly name: string;
  readonly kind: BindingKind;
  readonly scopeId: ScopeId;
  /** 声明该绑定的函数编号。 */
  readonly functionId: number;
  /** 在本函数环境 cells 中的索引。 */
  readonly slot: number;
  /** 是否被嵌套函数捕获（共享 Cell）。 */
  captured: boolean;
  /** 是否被读取（用于省略 @this/@arguments/@newTarget 等无引用时的初始化）。 */
  referenced: boolean;
}
