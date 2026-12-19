/**
 * 动态代码（eval / Function 构造器）拒绝规则。
 *
 * Byteveil 的绑定在编译期按静态槽位解析，运行时没有解析器；`eval` 无法在
 * 「调用时新增绑定且已被闭包观察」的环境模型下正确执行。此前只内联字符串
 * 字面量的直接 eval，其余形态交给宿主原生 eval：它看不到 VM 局部变量，语义
 * 错误，还会让代码以原生方式运行、绕过保护。因此整体判为不支持，由上层按
 * `fallback` 策略报错或保留原生实现。
 */

import {
  field,
  type FunctionLikeNode,
  type Node,
} from "../frontend/parser/ast-types.js";

/** 函数引用了动态代码时抛出；上层据此走 `fallback` 策略。 */
export class DynamicCodeError extends Error {
  readonly code = "BYV103";
  /** 触发拒绝的标识符在源码中的起始偏移。 */
  readonly position: number;

  constructor(name: "eval" | "Function", position: number) {
    super(
      name === "eval"
        ? "eval is not supported: Byteveil cannot virtualize functions that use eval"
        : "the Function constructor is not supported: Byteveil cannot virtualize functions that use it",
    );
    this.name = "DynamicCodeError";
    this.position = position;
  }
}

/**
 * 该标识符是否只是「名字」而非对绑定 `eval` / `Function` 的引用。
 *
 * 对象属性的键、非计算成员属性、类成员名、标签都不构成引用，`{ eval: 1 }`
 * 或 `obj.eval` 不应被误判。
 */
function isNamePosition(
  node: Node,
  parent: Node | undefined,
  key: string | undefined,
): boolean {
  if (!parent) return false;
  const computed = field(parent, "computed") === true;
  switch (parent.type) {
    case "MemberExpression":
      return key === "property" && !computed;
    case "Property":
    case "PropertyDefinition":
    case "MethodDefinition":
      return key === "key" && !computed;
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
      return key === "label";
    default:
      return false;
  }
}

/** `Function` 是否作为调用 / 构造的目标（含带标签模板）。 */
function isCallTarget(
  parent: Node | undefined,
  key: string | undefined,
): boolean {
  if (!parent) return false;
  switch (parent.type) {
    case "CallExpression":
    case "NewExpression":
      return key === "callee";
    case "TaggedTemplateExpression":
      return key === "tag";
    default:
      return false;
  }
}

/** 运行时节点类型守卫：仅判断 `type` 为字符串，不要求 `start`/`end`。 */
function isNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

/**
 * 递归检查函数（含嵌套闭包）是否引用 `eval` 或 `Function`。
 *
 * 嵌套函数与目标函数编译进同一个字节码模块，任一引用都必须让整次编译失败。
 * 静态检查只看源码可见的引用；运行期动态取得的 eval（如
 * `globalThis["ev" + "al"]`）不在此范围内，由运行时的调用守卫兜底。
 */
export function assertNoDynamicCode(fn: FunctionLikeNode): void {
  const scan = (
    node: Node,
    parent: Node | undefined,
    key: string | undefined,
  ): void => {
    if (node.type === "Identifier") {
      const name = String(field(node, "name"));
      if (name !== "eval" && name !== "Function") return;
      if (isNamePosition(node, parent, key)) return;
      // `Function` 只在不加载调用 / 构造时可执行：`Function.prototype`、
      // `typeof Function` 这类只读引用不生成代码，交给运行期守卫兜底。
      if (name === "Function" && !isCallTarget(parent, key)) return;
      throw new DynamicCodeError(name, Number(field(node, "start")) || 0);
    }
    for (const [childKey, value] of Object.entries(
      node as unknown as Record<string, unknown>,
    )) {
      if (childKey === "type" || childKey === "start" || childKey === "end") {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isNode(item)) scan(item, node, childKey);
        }
      } else if (isNode(value)) {
        scan(value, node, childKey);
      }
    }
  };
  scan(fn as unknown as Node, undefined, undefined);
}
