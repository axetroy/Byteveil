/**
 * 绑定（Binding）与作用域标识的类型定义。
 *
 * 标识符引用必须解析到 BindingId，而不是仅凭名字字符串判断身份，这样才能正确
 * 处理同名遮蔽、嵌套作用域与（后续的）闭包捕获。
 */

export type BindingId = number;
export type ScopeId = number;

export type BindingKind = "var" | "let" | "const" | "parameter" | "function";

export interface Binding {
  readonly id: BindingId;
  readonly name: string;
  readonly kind: BindingKind;
  readonly scopeId: ScopeId;
  /** 局部槽位索引（参数从 0 开始，其余依次递增）。 */
  readonly slot: number;
  /** 是否被嵌套函数捕获（M2 无闭包，恒为 false，预留给 M4）。 */
  readonly captured: boolean;
}
