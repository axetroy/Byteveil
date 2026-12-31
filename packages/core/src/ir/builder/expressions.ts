/**
 * 表达式降级：字面量、标识符、运算符、赋值、调用、模板、可选链。
 *
 * 每个方法约定：进入时不要求栈上有该表达式的操作数，退出时栈顶恰为结果值。
 */

import type { ClassInfo } from "../../analysis/scope.js";
import type { BindingId } from "../../analysis/binding.js";
import {
  asNode,
  field,
  type FunctionLikeNode,
  type Node,
} from "../../frontend/parser/ast-types.js";
import { asExpression, assertNever } from "../../frontend/ast/nodes.js";
import { isTruthyConstant } from "../fold.js";
import { type BinaryOperator, type BlockId } from "../nodes.js";
import { PatternBuilder } from "./patterns.js";
import {
  compoundToBinary,
  functionContainsSuper,
  isAnonymousFunctionLike,
  isParenthesized,
  unwrapChain,
} from "./helpers.js";

/**
 * 原始字面量节点的编译期值。
 *
 * 只收 boolean / number / string / bigint / null：RegExp 字面量是对象（每次求值
 * 都新建），不能当作常量折叠。
 */
function primitiveLiteral(
  node: Node | undefined,
):
  | { known: true; value: boolean | number | string | bigint | null }
  | { known: false } {
  if (!node || node.type !== "Literal") return { known: false };
  if (field(node, "regex")) return { known: false };
  const value = field(node, "value");
  if (value === null) return { known: true, value: null };
  if (
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string" ||
    typeof value === "bigint"
  ) {
    return { known: true, value };
  }
  return { known: false };
}

export abstract class ExpressionBuilder extends PatternBuilder {
  // —— 表达式降级（结果留在栈顶）——
  override compileExpression(node: Node | undefined): void {
    if (!node) {
      this.emit({ op: "push-undefined" });
      return;
    }

    const expr = asExpression(node);
    switch (expr.type) {
      case "Literal": {
        const regex = expr.regex;
        if (regex) {
          // 正则字面量：每次求值都新建对象（`/x/ !== /x/`）。不能用共享常量，
          // 否则同一字面量的两次求值会得到同一个对象。
          this.emit({ op: "load-global", name: "RegExp" });
          this.emit({ op: "push-const", value: regex.pattern });
          this.emit({ op: "push-const", value: regex.flags });
          this.emit({ op: "construct", argc: 2 });
          return;
        }
        // 普通字面量：acorn 的 node.value 即真值——数字/字符串/布尔，BigInt 字面量
        // （10n）的 value 是 BigInt 本身（node.bigint 仅为 "10n" 标记字符串，勿用）。
        this.emit({
          op: "push-const",
          value: expr.value as never,
        });
        return;
      }

      case "Identifier":
        this.compileIdentifier(expr);
        return;

      case "BinaryExpression":
        this.compileBinary(expr);
        return;

      case "LogicalExpression":
        this.compileLogical(expr);
        return;

      case "UnaryExpression":
        this.compileUnary(expr);
        return;

      case "AssignmentExpression":
        this.compileAssignment(expr);
        return;

      case "UpdateExpression":
        this.compileUpdate(expr);
        return;

      case "MemberExpression":
        this.compileMember(expr);
        return;

      case "CallExpression":
        this.compileCall(expr);
        return;

      case "ConditionalExpression":
        this.compileConditional(expr);
        return;

      case "ThisExpression": {
        // 词法 this：加载 @this 绑定（箭头函数经 up-scope 取外层）。
        const ref = this.analyzed.references.get(expr);
        if (ref) this.loadBinding(ref.binding, ref.depth);
        else this.emit({ op: "load-this" });
        return;
      }

      case "ImportExpression": {
        // 动态 import(source[, options])：求值参数后调用宿主 importFn，压入其 Promise。
        this.compileExpression(expr.source);
        const options = expr.options;
        if (options) {
          this.compileExpression(options);
          this.emit({ op: "dynamic-import", argc: 2 });
        } else {
          this.emit({ op: "dynamic-import", argc: 1 });
        }
        return;
      }

      case "MetaProperty": {
        const metaName = expr.meta.name;
        const propName = expr.property.name;
        // new.target：词法捕获（@newTarget 绑定，箭头函数经 up-scope 取外层）。
        if (metaName === "new" && propName === "target") {
          const ref = this.analyzed.references.get(expr);
          if (ref) this.loadBinding(ref.binding, ref.depth);
          else this.emit({ op: "load-new-target" });
          return;
        }
        // import.meta：压入宿主提供的模块元对象。
        if (metaName === "import" && propName === "meta") {
          this.emit({ op: "load-import-meta" });
          return;
        }
        throw new Error("IR build error: unsupported meta property");
      }

      case "Super":
        // `super` 只能作为成员访问 / 调用的目标，单独出现非法。
        throw new Error(
          "IR build error: super is only valid as a member or call target",
        );

      case "ArrayExpression":
        this.compileArray(expr);
        return;

      case "ObjectExpression":
        this.compileObject(expr);
        return;

      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const child = this.analyzed.childByNode.get(expr);
        if (!child)
          throw new Error("IR build error: missing nested function analysis");
        this.emit({ op: "make-closure", function: child.id });
        return;
      }

      case "ClassExpression":
        this.compileClass(expr);
        return;

      case "SequenceExpression": {
        const expressions = expr.expressions;
        expressions.forEach((inner, index) => {
          this.compileExpression(inner);
          if (index < expressions.length - 1) this.emit({ op: "pop" });
        });
        return;
      }

      case "ChainExpression":
        this.compileChain(expr);
        return;

      case "TaggedTemplateExpression":
        this.compileTaggedTemplate(expr);
        return;

      case "TemplateLiteral":
        this.compileTemplateLiteral(expr);
        return;

      case "YieldExpression":
        this.compileYield(expr);
        return;

      case "AwaitExpression":
        this.compileExpression(expr.argument);
        this.emit({ op: "await" });
        return;

      case "NewExpression":
        this.compileNew(expr);
        return;

      default:
        // 同 compileStatement：联合全覆盖时 `expr` 只能是 `never`。
        return assertNever(expr, "expression");
    }
  }

  compileIdentifier(node: Node): void {
    const name = String(field(node, "name"));
    if (name === "undefined") {
      this.emit({ op: "push-undefined" });
      return;
    }
    // 内联箭头函数体：节点引用属于被内联的子分析，重定向到调用方绑定 / 临时槽。
    const inline = this.inlineReferences?.get(node);
    if (inline) {
      this.loadBinding(inline.binding, inline.depth);
      return;
    }
    const ref = this.analyzed.references.get(node);
    if (
      name === "arguments" &&
      !ref &&
      this.analyzed.argumentsBinding !== undefined
    ) {
      // 普通函数中的 arguments 对象（未绑定到局部变量时）。
      this.emit({ op: "load-arguments" });
      return;
    }
    if (!ref) this.emit({ op: "load-global", name });
    else this.loadBinding(ref.binding, ref.depth);
  }

  /**
   * 尝试内联单表达式体箭头函数调用（仅当前函数顶层 const 声明，且调用位于
   * 声明之后）。返回 true 表示已发射内联 IR。
   *
   * 支持只读表达式子集：字面量、标识符、一元/二元/逻辑/条件、成员访问。
   * 任一节点不在子集内就放弃内联，回退普通 CALL 路径。
   */
  compileInlineArrowCall(
    callNode: Node,
    calleeNode: Node,
    list: unknown[],
  ): boolean {
    const candidates = this.inlineArrowCandidates;
    if (!candidates) return false;
    const calleeRef = this.analyzed.references.get(calleeNode);
    if (!calleeRef || calleeRef.depth !== 0) return false;
    const info = candidates.get(calleeRef.binding);
    if (!info) return false;
    if (list.length !== info.paramCount) return false;
    const callStart = (callNode as { start?: unknown }).start;
    if (typeof callStart !== "number" || callStart <= info.declaredEnd) {
      return false;
    }
    if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) return false;
    const body = asNode(field(info.child.fn, "body"));
    if (!body || body.type === "BlockStatement") return false;
    const overrides = new Map<
      Node,
      { binding?: BindingId; depth?: number; paramIndex?: number }
    >();
    const paramBindings = info.child.params;
    const seen = new Set<Node>();
    const validate = (expr: Node | undefined): boolean => {
      if (!expr) return false;
      if (seen.has(expr)) return true;
      seen.add(expr);
      switch (expr.type) {
        case "Literal":
          return field(expr, "regex") === undefined;
        case "Identifier": {
          const ref = info.child.references.get(expr);
          if (!ref) return true; // 全局名：按普通 load-global 编译
          const paramIndex = paramBindings.indexOf(ref.binding);
          if (paramIndex >= 0) {
            if (ref.depth !== 0) return false;
            overrides.set(expr, { paramIndex });
            return true;
          }
          if (ref.depth >= 1) {
            overrides.set(expr, {
              binding: ref.binding,
              depth: ref.depth - 1,
            });
            return true;
          }
          return false;
        }
        case "BinaryExpression":
          return (
            validate(asNode(field(expr, "left"))) &&
            validate(asNode(field(expr, "right")))
          );
        case "LogicalExpression":
          return (
            validate(asNode(field(expr, "left"))) &&
            validate(asNode(field(expr, "right")))
          );
        case "ConditionalExpression":
          return (
            validate(asNode(field(expr, "test"))) &&
            validate(asNode(field(expr, "consequent"))) &&
            validate(asNode(field(expr, "alternate")))
          );
        case "UnaryExpression":
          return (
            String(field(expr, "operator")) !== "delete" &&
            validate(asNode(field(expr, "argument")))
          );
        case "MemberExpression": {
          const propertyNode = asNode(field(expr, "property"));
          if (
            field(expr, "computed") !== true &&
            propertyNode?.type === "PrivateIdentifier"
          ) {
            // 私有成员依赖词法类作用域解析，保守回退为普通调用。
            return false;
          }
          return (
            validate(asNode(field(expr, "object"))) &&
            (field(expr, "computed") !== true || validate(propertyNode))
          );
        }
        default:
          return false;
      }
    };
    if (!validate(body)) return false;

    // 求值实参并存入临时槽：保持从左到右求值，每个实参只求值一次。
    const argTemps: BindingId[] = [];
    for (const arg of list) {
      this.compileExpression(asNode(arg));
      const tmp = this.newTemp();
      this.emit({ op: "store-local", binding: tmp });
      argTemps.push(tmp);
    }
    const resolved = new Map<
      Node,
      { readonly binding: BindingId; readonly depth: number }
    >();
    for (const [expr, entry] of overrides) {
      if (entry.paramIndex !== undefined) {
        resolved.set(expr, {
          binding: argTemps[entry.paramIndex]!,
          depth: 0,
        });
      } else {
        resolved.set(expr, {
          binding: entry.binding!,
          depth: entry.depth!,
        });
      }
    }
    const previous = this.inlineReferences;
    this.inlineReferences = resolved;
    try {
      this.compileExpression(body);
    } finally {
      this.inlineReferences = previous;
    }
    return true;
  }

  compileBinary(node: Node): void {
    const leftNode = asNode(field(node, "left"))!;
    // `#x in obj`：检查私有字段是否存在（不触发品牌 TypeError）。
    if (
      String(field(node, "operator")) === "in" &&
      leftNode.type === "PrivateIdentifier"
    ) {
      const p = this.resolvePriv(String(field(leftNode, "name")));
      this.compileExpression(asNode(field(node, "right"))!);
      this.emit({ op: "has-priv", priv: p.privId, depth: p.depth ?? 0 });
      return;
    }
    this.compileExpression(leftNode);
    this.compileExpression(asNode(field(node, "right"))!);
    this.emit({
      op: "binary",
      operator: String(field(node, "operator")) as BinaryOperator,
    });
  }

  /** 无副作用平凡读取：参数槽（始终已初始化）或非正则字面量。 */
  isTrivialPureRead(node: Node | undefined): boolean {
    if (!node) return false;
    if (node.type === "Literal") return field(node, "regex") === undefined;
    if (node.type !== "Identifier") return false;
    const name = String(field(node, "name"));
    if (name === "undefined") return true;
    const ref = this.analyzed.references.get(node);
    if (!ref || ref.depth !== 0) return false;
    return this.analyzed.bindings.get(ref.binding)?.kind === "parameter";
  }

  compileLogical(node: Node): void {
    const operator = String(field(node, "operator"));
    const leftNode = asNode(field(node, "left"))!;
    const rightNode = asNode(field(node, "right"))!;
    // 左操作数是原始字面量时结果在编译期就能确定：只编译被选中的分支，
    // 避免为死分支建立基本块与临时槽。
    const literal = primitiveLiteral(leftNode);
    if (literal.known) {
      if (operator === "&&") {
        this.compileExpression(
          isTruthyConstant(literal.value) ? rightNode : leftNode,
        );
      } else if (operator === "||") {
        this.compileExpression(
          isTruthyConstant(literal.value) ? leftNode : rightNode,
        );
      } else {
        this.compileExpression(literal.value === null ? rightNode : leftNode);
      }
      return;
    }
    // `a ?? b` 两侧都是安全的平凡读取（参数槽 / 字面量）时，先求值两侧再
    // 单条 nullish-select 选择：右侧读取无副作用，省掉分支基本块与临时槽。
    if (
      operator === "??" &&
      this.isTrivialPureRead(leftNode) &&
      this.isTrivialPureRead(rightNode)
    ) {
      this.compileExpression(leftNode);
      this.compileExpression(rightNode);
      this.emit({ op: "nullish-select" });
      return;
    }
    const tmp = this.newTemp();

    this.compileExpression(leftNode);

    const rightBlock = this.newBlock();
    const endBlock = this.newBlock();
    if (operator === "??") {
      // 空值合并：把左值存入临时槽（不保留栈副本），再判断是否为 null/undefined。
      // 若保留副本，短路与非短路路径都会残留一个左值，嵌套在成员访问等位置时
      // 会破坏栈平衡（例如 `o[x ?? 1]` 取到错误的对象）。
      this.emit({ op: "store-local", binding: tmp });
      this.emit({ op: "load-local", binding: tmp });
      this.emit({ op: "push-const", value: null });
      this.emit({ op: "binary", operator: "==" });
      this.terminate({
        op: "branch",
        then: rightBlock.id,
        else: endBlock.id,
      });
    } else {
      // || / &&：保留一份左值作为短路结果，分支条件消费其副本。
      this.emit({ op: "dup" });
      this.emit({ op: "store-local", binding: tmp });
      this.terminate(
        operator === "&&"
          ? { op: "branch", then: rightBlock.id, else: endBlock.id }
          : { op: "branch", then: endBlock.id, else: rightBlock.id },
      );
    }

    this.start(rightBlock.id);
    this.compileExpression(rightNode);
    this.emit({ op: "store-local", binding: tmp });
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(endBlock.id);
    this.emit({ op: "load-local", binding: tmp });
  }

  compileUnary(node: Node): void {
    const operator = String(field(node, "operator"));
    if (operator === "delete") {
      const argument = asNode(field(node, "argument"))!;
      if (argument.type === "MemberExpression") {
        // delete super.x：规范要求先取 this 绑定（未初始化即抛 ReferenceError），
        // 再求值键，最后才抛「不可删除 super 引用」的 ReferenceError。
        if (asNode(field(argument, "object"))?.type === "Super") {
          this.emit({ op: "super-check-this" });
          this.compileComputedKey(argument);
          this.emit({ op: "pop" });
          this.emitThrowExpression(
            "SuperReferences may not be deleted",
            "ReferenceError",
          );
          return;
        }
        this.compileExpression(asNode(field(argument, "object"))!);
        this.compileComputedKey(argument);
        this.emit({ op: "delete" });
        return;
      }
      // delete 标识符：局部绑定返回 false（非严格）/ 语法错误（严格）；
      // 未解析标识符 / 隐式全局 / 全局绑定走 [[Delete]]（可删除属性返回 true，不可删除返回 false）。
      if (argument.type === "Identifier") {
        const ref = this.analyzed.references.get(argument);
        if (ref) {
          const binding = this.analyzed.bindings.get(ref.binding);
          const isLocalBinding =
            binding &&
            (binding.kind === "var" ||
              binding.kind === "let" ||
              binding.kind === "const" ||
              binding.kind === "parameter" ||
              binding.kind === "function");
          if (isLocalBinding) {
            if (this.analyzed.strict) {
              // 严格模式下删除局部绑定是早期语法错误。
              this.emitThrowExpression(
                "Cannot delete local variable",
                "SyntaxError",
              );
              return;
            }
            this.emit({ op: "push-const", value: false });
            return;
          }
        }
        const name = String(field(argument, "name"));
        // 宿主作用域里的声明不是可删除属性：原生解析到绑定，[[Delete]] 返回 false。
        // 这些名字也不在 globalThis 上，走属性删除会错成 true。
        if (this.hostBindings?.has(name)) {
          this.emit({ op: "push-const", value: false });
          return;
        }
        // 交给运行时按 ResolveBinding 语义判断：命中realm / 宿主的全局词法绑定
        // 时删除失败（false），否则才对全局对象做属性删除。
        this.emit({ op: "delete-global", name });
        return;
      }
      this.compileExpression(argument);
      this.emit({ op: "pop" });
      this.emit({ op: "push-const", value: true });
      return;
    }
    const argument = asNode(field(node, "argument"))!;
    if (operator === "typeof") {
      // typeof 未声明标识符：不抛 ReferenceError，返回 "undefined"。
      // （`arguments` 是特殊的隐式绑定，需走正常路径。）
      if (
        argument.type === "Identifier" &&
        String(field(argument, "name")) !== "arguments" &&
        !this.inlineReferences?.has(argument) &&
        !this.analyzed.references.get(argument)
      ) {
        this.emit({ op: "push-const", value: String(field(argument, "name")) });
        this.emit({ op: "typeof-global" });
        return;
      }
      this.compileExpression(argument);
      this.emit({ op: "unary", operator: "typeof" });
      return;
    }
    this.compileExpression(argument);
    if (operator === "-") this.emit({ op: "unary", operator: "-" });
    else if (operator === "!") this.emit({ op: "unary", operator: "!" });
    else if (operator === "~") this.emit({ op: "unary", operator: "~" });
    else if (operator === "+") {
      // 一元加：执行 ToNumber（会触发 valueOf，BigInt/Symbol 抛 TypeError）。
      this.emit({ op: "unary", operator: "+" });
    } else if (operator === "void") {
      this.emit({ op: "unary", operator: "void" });
    } else {
      throw new Error(`IR build error: unsupported unary operator ${operator}`);
    }
  }

  /**
   * 写入隐式全局并把值留在栈顶作为表达式结果。
   *
   * 优先写全局属性；全局对象上没有同名属性、但 realm 的全局词法环境里有
   * 绑定（宿主脚本声明的顶层 let / const）时写入那个绑定。
   */
  override emitWriteGlobal(name: string): void {
    this.emit({ op: "set-global-ref", name });
  }

  /** 严格模式隐式全局写入前检查名字能否解析为全局绑定，不能则抛 ReferenceError。 */
  emitStrictGlobalExistenceCheck(name: string): void {
    this.emit({ op: "resolve-global", name });
    const ok = this.newBlock();
    const fail = this.newBlock();
    this.terminate({ op: "branch", then: ok.id, else: fail.id });
    this.start(fail.id);
    this.emit({ op: "load-global", name: "ReferenceError" });
    this.emit({
      op: "push-const",
      value: `cannot assign to unresolvable reference '${name}'`,
    });
    this.emit({ op: "construct", argc: 1 });
    this.terminate({ op: "throw" });
    this.start(ok.id);
  }

  /** 未绑定标识符的赋值（隐式全局）：普通赋值、复合赋值与逻辑赋值。 */
  compileImplicitGlobalAssignment(
    name: string,
    operator: string,
    right: Node,
    /** 普通 `=` 时匿名函数 / 类的推导名；模块体导出绑定就走这条路径。 */
    inferredName?: string,
  ): void {
    if (operator === "&&=" || operator === "||=" || operator === "??=") {
      const current = this.newTemp();
      const result = this.newTemp();
      // 读取阶段：未解析引用抛 ReferenceError（GetValue 早于右值求值）。
      this.emit({ op: "load-global", name });
      this.emit({ op: "store-local", binding: current });
      this.emit({ op: "load-local", binding: current });
      this.emit({ op: "store-local", binding: result });

      // 未解析标识符的逻辑赋值：短路时不做 PutValue；真正写入时（右值求值之后）
      // 才检查存在性，不存在则抛 ReferenceError。
      const assignBlock = this.newBlock();
      const endBlock = this.newBlock();
      this.emit({ op: "load-local", binding: current });
      if (operator === "??=") {
        this.emit({ op: "push-const", value: null });
        this.emit({ op: "binary", operator: "==" });
        this.terminate({
          op: "branch",
          then: assignBlock.id,
          else: endBlock.id,
        });
      } else {
        this.terminate(
          operator === "&&="
            ? { op: "branch", then: assignBlock.id, else: endBlock.id }
            : { op: "branch", then: endBlock.id, else: assignBlock.id },
        );
      }
      this.start(assignBlock.id);
      this.compileExpression(right);
      this.emit({ op: "store-local", binding: result });

      this.emit({ op: "push-const", value: name });
      this.emit({ op: "load-global", name: "globalThis" });
      this.emit({ op: "binary", operator: "in" });
      const throwBlock = this.newBlock();
      const writeBlock = this.newBlock();
      this.terminate({
        op: "branch",
        then: writeBlock.id,
        else: throwBlock.id,
      });
      this.start(throwBlock.id);
      this.emit({ op: "load-global", name: "ReferenceError" });
      this.emit({
        op: "push-const",
        value: `cannot assign to unresolvable reference '${name}'`,
      });
      this.emit({ op: "construct", argc: 1 });
      this.terminate({ op: "throw" });

      this.start(writeBlock.id);
      this.emit({ op: "load-local", binding: result });
      this.emitWriteGlobal(name);
      this.emit({ op: "pop" });
      this.terminate({ op: "jump", target: endBlock.id });
      this.start(endBlock.id);
      this.emit({ op: "load-local", binding: result });
      return;
    }

    if (this.analyzed.strict || operator !== "=") {
      // 复合赋值/严格模式：先检查存在性，不存在则抛 ReferenceError（非 "=" 的松模式也如此）。
      this.compileStrictGlobalAssignment(name, operator, right, inferredName);
      return;
    }
    // 未解析引用上的 `=` 同样要做 NamedEvaluation：宿主全局 / 宿主绑定桥接
    // 都按这条路径写入，漏掉会让 `export function f` 变成 name 为空串的函数。
    this.compileNamedExpression(right, inferredName);
    this.emitWriteGlobal(name);
  }

  /** 严格模式下未解析标识符的赋值：PutValue 时不存在则抛 ReferenceError。 */
  compileStrictGlobalAssignment(
    name: string,
    operator: string,
    right: Node,
    inferredName?: string,
  ): void {
    const current = this.newTemp();
    const result = this.newTemp();
    const existed = this.newTemp();

    // ResolveBinding 在求值 LHS 时完成：先把「此刻是否可解析」记下来。
    // 未解析引用（strict PutValue）无论右值是否顺带创建了同名属性都要抛错，
    // 不能等到右值之后再看属性是否存在。
    this.emit({ op: "resolve-global", name });
    this.emit({ op: "store-local", binding: existed });

    // 复合/逻辑赋值先读取（可能触发 getter 删除属性）；未解析引用在此抛错。
    if (operator !== "=") {
      this.emit({ op: "load-global", name });
      this.emit({ op: "store-local", binding: current });
    }

    if (operator === "=") {
      this.compileNamedExpression(right, inferredName);
    } else {
      this.emit({ op: "load-local", binding: current });
      this.compileExpression(right);
      this.emit({ op: "binary", operator: compoundToBinary(operator) });
    }
    this.emit({ op: "store-local", binding: result });

    // PutValue：existed && stillExists。已解析引用被右值删除时由 SetMutableBinding
    // 复核（`x = (delete globalThis.x, 1)`），未解析引用直接抛错。
    this.emit({ op: "load-local", binding: existed });
    this.emit({ op: "resolve-global", name });
    this.emit({ op: "binary", operator: "&" });

    const throwBlock = this.newBlock();
    const assignBlock = this.newBlock();
    const endBlock = this.newBlock();

    this.terminate({ op: "branch", then: assignBlock.id, else: throwBlock.id });

    this.start(throwBlock.id);
    this.emit({ op: "load-global", name: "ReferenceError" });
    this.emit({
      op: "push-const",
      value: `cannot assign to unresolvable reference '${name}'`,
    });
    this.emit({ op: "construct", argc: 1 });
    this.terminate({ op: "throw" });

    this.start(assignBlock.id);
    this.emit({ op: "load-local", binding: result });
    this.emitWriteGlobal(name);
    this.emit({ op: "pop" });
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(endBlock.id);
    this.emit({ op: "load-local", binding: result });
  }

  compileAssignment(node: Node): void {
    const operator = String(field(node, "operator"));
    const left = asNode(field(node, "left"))!;
    const right = asNode(field(node, "right"))!;

    // 解构赋值：({a} = obj) / [a] = arr / ({a = 1} = obj)。
    if (
      operator === "=" &&
      (left.type === "ObjectPattern" || left.type === "ArrayPattern")
    ) {
      const pattern = this.analyzed.declarationPatterns.get(left);
      if (pattern) {
        // 解构表达式结果是右值：先把 RHS 存入临时变量（initPattern 会消费它），
        // 再压回栈顶作为表达式的求值结果。
        const rhsTemp = this.newTemp();
        this.compileExpression(right);
        this.emit({ op: "store-local", binding: rhsTemp });
        this.emit({ op: "load-local", binding: rhsTemp });
        this.initPattern(pattern);
        this.emit({ op: "load-local", binding: rhsTemp });
        return;
      }
      throw new Error(
        "IR build error: destructuring assignment missing pattern",
      );
    }

    // 逻辑赋值先算一次目标值，按需短路，最后把结果写回。
    if (operator === "&&=" || operator === "||=" || operator === "??=") {
      if (left.type === "Identifier" && !this.analyzed.references.get(left)) {
        this.compileImplicitGlobalAssignment(
          String(field(left, "name")),
          operator,
          right,
        );
        return;
      }
      this.compileLogicalAssignment(left, right, operator, node);
      return;
    }

    if (left.type === "Identifier") {
      const name = String(field(left, "name"));
      const ref = this.analyzed.references.get(left);
      if (!ref) {
        // 未解析引用（含宿主绑定）：普通 `=` 也要做 NamedEvaluation。
        this.compileImplicitGlobalAssignment(
          name,
          operator,
          right,
          operator === "=" && !isParenthesized(left, node) ? name : undefined,
        );
        return;
      }
      if (operator === "=") {
        // 命名求值：匿名函数 / 类表达式赋值给标识符时推断 name。
        // `(fn) = f` 的赋值目标是括号覆盖语法，不是 IdentifierReference，不推断。
        this.compileNamedExpression(
          right,
          isAnonymousFunctionLike(right) && !isParenthesized(left, node)
            ? name
            : undefined,
        );
      } else {
        this.loadBinding(ref.binding, ref.depth);
        this.compileExpression(right);
        this.emit({ op: "binary", operator: compoundToBinary(operator) });
      }
      this.emit({ op: "dup" });
      this.storeBinding(ref.binding, ref.depth);
      return;
    }

    if (left.type === "MemberExpression") {
      // super.x = v：receiver 必须是当前 this，需专用的 super-set。
      if (asNode(field(left, "object"))?.type === "Super") {
        const home = this.newTemp();
        const key = this.newTemp();
        this.emit({ op: "super-check-this" });
        this.emit({ op: "load-home" });
        this.emit({ op: "store-local", binding: home });
        if (operator === "=") {
          // 简单赋值：键表达式在右值之前求值，但 ToPropertyKey 和 base 空值检查
          // 都属于 PutValue，须等右值求值完成后在 super-set 内做。
          this.compileComputedKey(left);
          this.emit({ op: "store-local", binding: key });
          this.compileExpression(right);
        } else {
          this.compileReusablePropertyKey(left, home);
          this.emit({ op: "store-local", binding: key });
          this.emit({ op: "load-local", binding: home });
          this.emit({ op: "load-local", binding: key });
          this.emit({ op: "super-get" });
          this.compileExpression(right);
          this.emit({ op: "binary", operator: compoundToBinary(operator) });
        }
        const value = this.newTemp();
        this.emit({ op: "store-local", binding: value });
        this.emit({ op: "load-local", binding: home });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "load-local", binding: value });
        this.emit({ op: "super-set" });
        this.emit({ op: "load-local", binding: value });
        return;
      }
      // 私有字段赋值 this.#x = v / this.#s = v（含复合）：经 set-priv / set-priv-static。
      const leftProp = asNode(field(left, "property"));
      if (leftProp?.type === "PrivateIdentifier") {
        const p = this.resolvePriv(String(field(leftProp, "name")));
        // 私有方法与只读访问器都不可写：统一走访问器分支，在 PutValue 处抛 TypeError。
        if (p.kind === "accessor" || p.kind === "method") {
          // 私有访问器赋值 obj.#x = v / obj.#x op= v：经 mangled 键触发 setter。
          const key = this.privMethodKey(p.privId);
          const objTemp = this.newTemp();
          const valueTemp = this.newTemp();
          this.compileExpression(asNode(field(left, "object"))!);
          this.emit({ op: "store-local", binding: objTemp });
          if (operator === "=") {
            this.compileExpression(right);
          } else {
            this.emit({ op: "load-local", binding: objTemp });
            this.emit({ op: "push-const", value: key });
            this.emit({ op: "get-property" });
            this.compileExpression(right);
            this.emit({ op: "binary", operator: compoundToBinary(operator) });
          }
          this.emit({ op: "store-local", binding: valueTemp });
          if (p.setFnId === undefined) {
            // 只读私有访问器赋值：没有 setter 时抛 TypeError（读取与 RHS 求值均已发生）。
            this.emitThrowExpression(
              "Byteveil VM: cannot set private accessor without a setter",
            );
            return;
          }
          this.emit({ op: "load-local", binding: objTemp });
          this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
          this.emit({ op: "push-const", value: key });
          this.emit({ op: "load-local", binding: valueTemp });
          this.emit({ op: "set-property" });
          this.emit({ op: "load-local", binding: valueTemp });
          return;
        }
        // 赋值表达式结果为新值，须留在栈顶（外层表达式语句会 pop 丢弃）。
        const result = this.newTemp();
        if (p.kind === "static") {
          if (operator === "=") {
            this.compileExpression(right);
          } else {
            this.emit({ op: "get-priv-static", priv: p.privId });
            this.compileExpression(right);
            this.emit({ op: "binary", operator: compoundToBinary(operator) });
          }
          this.emit({ op: "store-local", binding: result });
          this.emit({ op: "load-local", binding: result });
          this.emit({ op: "set-priv-static", priv: p.privId });
          this.emit({ op: "load-local", binding: result });
          return;
        }
        // 实例私有字段：recv.#x op= v 即 计算 (recv.#x op v) 写回 recv。
        this.compileExpression(asNode(field(left, "object"))!);
        if (operator === "=") {
          this.compileExpression(right);
        } else {
          this.emit({ op: "dup" });
          this.emit({ op: "get-priv", priv: p.privId, depth: p.depth ?? 0 });
          this.compileExpression(right);
          this.emit({ op: "binary", operator: compoundToBinary(operator) });
        }
        this.emit({ op: "store-local", binding: result });
        this.emit({ op: "load-local", binding: result });
        // 字段声明初始化安装品牌；普通赋值的品牌检查在运行期 set-priv 完成。
        this.emit({
          op: field(node, "bvPrivInit") === true ? "init-priv" : "set-priv",
          priv: p.privId,
          depth: p.depth ?? 0,
        });
        this.emit({ op: "load-local", binding: result });
        return;
      }
      const obj = this.newTemp();
      const key = this.newTemp();
      // 目标对象与键只求值一次，存入临时槽。
      this.compileExpression(asNode(field(left, "object"))!);
      this.emit({ op: "store-local", binding: obj });
      if (operator === "=") {
        // 简单赋值：规范把 base 的 ToObject 与键的 ToPropertyKey 都推迟到
        // PutValue（set-property），此时只求值键表达式、保留原始值，
        // 等 RHS 求值完成后再由 set-property 转换 —— 这样键的副作用
        // （如 toString 抛错）发生在 RHS 之后。
        this.compileComputedKey(left);
      } else {
        // 复合赋值 / 逻辑赋值需要先 GetValue：空值检查与键转换必须在
        // RHS 之前完成，并缓存转换后的键供写回复用。
        this.compileReusablePropertyKey(left, obj);
      }
      this.emit({ op: "store-local", binding: key });

      if (operator === "=") {
        this.compileExpression(right);
      } else {
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "get-property" });
        this.compileExpression(right);
        this.emit({ op: "binary", operator: compoundToBinary(operator) });
      }

      // 保存表达式结果，再回填 value 执行 set-property。
      const value = this.newTemp();
      this.emit({ op: "store-local", binding: value });
      this.emit({ op: "load-local", binding: obj });
      this.emit({ op: "load-local", binding: key });
      this.emit({ op: "load-local", binding: value });
      // 字段声明初始化按 DefineField 语义（CreateDataPropertyOrThrow）定义自有属性：
      // 走 [[Set]] 会触发原型链上的 setter，`__proto__` 也会被当成原型改写。
      if (field(node, "bvFieldInit") === true) {
        this.emit({ op: "define-field" });
      } else {
        this.emit({ op: "set-property" });
      }
      this.emit({ op: "load-local", binding: value });
      return;
    }

    throw new Error(
      "IR build error: unsupported assignment target or compound assignment",
    );
  }

  /** 逻辑赋值（&&= / ||= / ??=）：短路时不写回。 */
  compileLogicalAssignment(
    left: Node,
    right: Node,
    operator: string,
    whole: Node,
  ): void {
    const current = this.newTemp();
    const result = this.newTemp();
    const obj = this.newTemp();
    const key = this.newTemp();

    // 未绑定标识符：委托给隐式全局赋值。
    if (left.type === "Identifier" && !this.analyzed.references.has(left)) {
      this.compileImplicitGlobalAssignment(
        String(field(left, "name")),
        operator,
        right,
      );
      return;
    }
    if (left.type === "Identifier") {
      const ref = this.analyzed.references.get(left)!;
      this.loadBinding(ref.binding, ref.depth);
    } else if (left.type === "MemberExpression") {
      const propNode = asNode(field(left, "property"));
      if (propNode?.type === "PrivateIdentifier") {
        // 私有字段：先求值 obj 并存槽，再读取私有成员。
        this.compileExpression(asNode(field(left, "object"))!);
        this.emit({ op: "store-local", binding: obj });
        const p = this.resolvePriv(String(field(propNode, "name")));
        if (p.kind === "method") {
          const privKey = this.privMethodKey(p.privId);
          this.emit({ op: "load-local", binding: obj });
          this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
          this.emit({ op: "push-const", value: privKey });
          this.emit({ op: "get-property" });
        } else if (p.kind === "accessor") {
          // 只有 setter 的私有访问器：复合赋值的读阶段抛 TypeError。
          if (p.getFnId === undefined) {
            this.emitThrowExpression(
              "Byteveil VM: cannot get private accessor without a getter",
            );
          } else {
            const privKey = this.privMethodKey(p.privId);
            this.emit({ op: "load-local", binding: obj });
            this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
            this.emit({ op: "push-const", value: privKey });
            this.emit({ op: "get-property" });
          }
        } else if (p.kind === "static") {
          this.emit({ op: "get-priv-static", priv: p.privId });
        } else {
          this.emit({ op: "load-local", binding: obj });
          this.emit({ op: "get-priv", priv: p.privId, depth: p.depth ?? 0 });
        }
      } else if (asNode(field(left, "object"))?.type === "Super") {
        this.emit({ op: "super-check-this" });
        this.emit({ op: "load-home" });
        this.emit({ op: "store-local", binding: obj });
        this.compileReusablePropertyKey(left, obj);
        this.emit({ op: "store-local", binding: key });
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "super-get" });
      } else {
        this.compileExpression(asNode(field(left, "object"))!);
        this.emit({ op: "store-local", binding: obj });
        this.compileReusablePropertyKey(left, obj);
        this.emit({ op: "store-local", binding: key });
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "get-property" });
      }
    } else {
      throw new Error(
        "IR build error: unsupported assignment target or compound assignment",
      );
    }

    this.emit({ op: "store-local", binding: current });
    this.emit({ op: "load-local", binding: current });
    this.emit({ op: "store-local", binding: result });

    const assignBlock = this.newBlock();
    const endBlock = this.newBlock();

    this.emit({ op: "load-local", binding: current });
    if (operator === "??=") {
      this.emit({ op: "push-const", value: null });
      this.emit({ op: "binary", operator: "==" });
      this.terminate({
        op: "branch",
        then: assignBlock.id,
        else: endBlock.id,
      });
    } else {
      this.terminate(
        operator === "&&="
          ? { op: "branch", then: assignBlock.id, else: endBlock.id }
          : { op: "branch", then: endBlock.id, else: assignBlock.id },
      );
    }

    this.start(assignBlock.id);
    // 命名求值：匿名函数赋值给标识符时推断函数名（括号包裹的目标不推断）。
    this.compileNamedExpression(
      right,
      left.type === "Identifier" &&
        !isParenthesized(left, whole) &&
        isAnonymousFunctionLike(right)
        ? String(field(left, "name"))
        : undefined,
    );
    this.emit({ op: "store-local", binding: result });
    let threw = false;
    if (left.type === "Identifier") {
      const ref = this.analyzed.references.get(left)!;
      this.emit({ op: "load-local", binding: result });
      this.storeBinding(ref.binding, ref.depth);
    } else {
      const propNode = asNode(field(left, "property"));
      if (propNode?.type === "PrivateIdentifier") {
        // 私有字段写回。
        const p = this.resolvePriv(String(field(propNode, "name")));
        if (p.kind === "method") {
          // 私有方法不可写：PutValue 抛 TypeError。
          this.emit({ op: "load-global", name: "TypeError" });
          this.emit({
            op: "push-const",
            value: "Byteveil VM: cannot assign to a private method",
          });
          this.emit({ op: "construct", argc: 1 });
          this.terminate({ op: "throw" });
          threw = true;
        } else if (p.kind === "accessor") {
          if (p.setFnId === undefined) {
            // 只读私有访问器：没有 setter 时 PutValue 抛 TypeError。
            this.emit({ op: "load-global", name: "TypeError" });
            this.emit({
              op: "push-const",
              value:
                "Byteveil VM: cannot set private accessor without a setter",
            });
            this.emit({ op: "construct", argc: 1 });
            this.terminate({ op: "throw" });
            threw = true;
          } else {
            const privKey = this.privMethodKey(p.privId);
            this.emit({ op: "load-local", binding: obj });
            this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
            this.emit({ op: "push-const", value: privKey });
            this.emit({ op: "load-local", binding: result });
            this.emit({ op: "set-property" });
          }
        } else if (p.kind === "static") {
          this.emit({ op: "load-local", binding: result });
          this.emit({ op: "set-priv-static", priv: p.privId });
        } else {
          this.emit({ op: "load-local", binding: obj });
          this.emit({ op: "load-local", binding: result });
          this.emit({ op: "set-priv", priv: p.privId, depth: p.depth ?? 0 });
        }
      } else if (asNode(field(left, "object"))?.type === "Super") {
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "load-local", binding: result });
        this.emit({ op: "super-set" });
      } else {
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "load-local", binding: result });
        this.emit({ op: "set-property" });
      }
    }
    if (!threw) this.terminate({ op: "jump", target: endBlock.id });

    this.start(endBlock.id);
    this.emit({ op: "load-local", binding: result });
  }

  compileUpdate(node: Node): void {
    const argument = asNode(field(node, "argument"))!;
    const ref = this.analyzed.references.get(argument);
    const prefix = field(node, "prefix") === true;
    const delta = String(field(node, "operator")) === "++" ? 1 : -1;

    // ++/-- 先对旧值做 ToNumeric，再按 number / BigInt 计算 ±1。
    // 后缀返回转换后的旧值，前缀返回新值。
    const emitUpdate = (): void => {
      this.emit({ op: "update-numeric", delta });
    };

    if (!ref && argument.type === "Identifier") {
      // 隐式全局 ++/--：读取必须走 LOAD_GLOBAL，未声明时抛 ReferenceError。
      const name = String(field(argument, "name"));
      this.emit({ op: "load-global", name });
      this.emit({ op: "to-numeric" });
      if (prefix) {
        emitUpdate();
        if (this.analyzed.strict) {
          // 严格模式 PutValue：getter 可能删除属性，写入前重新检查存在性。
          const next = this.newTemp();
          this.emit({ op: "store-local", binding: next });
          this.emitStrictGlobalExistenceCheck(name);
          this.emit({ op: "load-local", binding: next });
          this.emitWriteGlobal(name);
          return;
        }
        this.emitWriteGlobal(name);
        return;
      }
      // 后缀：旧值留在栈底，update 消费副本，写入新值后弹出新值得到旧值。
      this.emit({ op: "dup" });
      emitUpdate();
      if (this.analyzed.strict) {
        const next = this.newTemp();
        this.emit({ op: "store-local", binding: next });
        this.emitStrictGlobalExistenceCheck(name);
        this.emit({ op: "load-local", binding: next });
        this.emitWriteGlobal(name);
        this.emit({ op: "pop" });
        return;
      }
      this.emitWriteGlobal(name);
      this.emit({ op: "pop" });
      return;
    }
    if (!ref && argument.type === "MemberExpression") {
      // 成员目标 ++/--：对象与键只求值一次。
      const isSuper = asNode(field(argument, "object"))?.type === "Super";
      const obj = this.newTemp();
      const key = this.newTemp();
      if (isSuper) {
        this.emit({ op: "super-check-this" });
        this.emit({ op: "load-home" });
      } else {
        this.compileExpression(asNode(field(argument, "object"))!);
      }
      this.emit({ op: "store-local", binding: obj });
      this.compileReusablePropertyKey(argument, obj);
      this.emit({ op: "store-local", binding: key });

      this.emit({ op: "load-local", binding: obj });
      this.emit({ op: "load-local", binding: key });
      if (isSuper) {
        this.emit({ op: "super-get" });
      } else {
        this.emit({ op: "get-property" });
      }
      this.emit({ op: "to-numeric" });

      const next = this.newTemp();
      if (prefix) {
        emitUpdate();
        this.emit({ op: "store-local", binding: next });
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        this.emit({ op: "load-local", binding: next });
        if (isSuper) {
          this.emit({ op: "super-set" });
        } else {
          this.emit({ op: "set-property" });
        }
        this.emit({ op: "load-local", binding: next });
        return;
      }

      // 后缀：旧值留在栈底，update 消费副本，写入新值后旧值即表达式结果。
      this.emit({ op: "dup" });
      emitUpdate();
      this.emit({ op: "store-local", binding: next });
      this.emit({ op: "load-local", binding: obj });
      this.emit({ op: "load-local", binding: key });
      this.emit({ op: "load-local", binding: next });
      if (isSuper) {
        this.emit({ op: "super-set" });
      } else {
        this.emit({ op: "set-property" });
      }
      return;
    }
    if (!ref) throw new Error("IR build error: ++/-- target missing binding");

    this.loadBinding(ref.binding, ref.depth);
    this.emit({ op: "to-numeric" });
    if (prefix) {
      emitUpdate();
      this.emit({ op: "dup" });
      this.storeBinding(ref.binding, ref.depth);
      return;
    }
    // 后缀：dup 保留 ToNumeric 后的旧值，update 消费副本，store 弹出新值，
    // 栈顶留下旧值作为表达式结果。
    this.emit({ op: "dup" });
    emitUpdate();
    this.storeBinding(ref.binding, ref.depth);
  }

  compileMember(node: Node): void {
    const objectNode = asNode(field(node, "object"))!;
    // super.x：home 对象即 super 的目标（父原型 / 父构造），receiver 为当前 this。
    if (objectNode.type === "Super") {
      this.emit({ op: "super-check-this" });
      this.emit({ op: "load-home" });
      this.compileComputedKey(node);
      this.emit({ op: "super-get" });
      return;
    }
    // 私有成员：#x（字段经 get-priv 品牌检查）、#s（静态槽）、#m（mangled 键）、#x 访问器（mangled 键）。
    const propertyNode = asNode(field(node, "property"));
    if (propertyNode?.type === "PrivateIdentifier") {
      const p = this.resolvePriv(String(field(propertyNode, "name")));
      if (p.kind === "method") {
        this.compileExpression(objectNode);
        const key = this.privMethodKey(p.privId);
        this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
        this.emit({ op: "push-const", value: key });
        this.emit({ op: "get-property" });
        return;
      }
      if (p.kind === "accessor") {
        // 只有 setter 的私有访问器没有 [[Get]]：读取时须抛 TypeError
        // （PrivateFieldGet 语义），而非返回 undefined。先求值接收者以保留副作用，
        // 再无条件抛错。
        if (p.getFnId === undefined) {
          this.compileExpression(objectNode);
          this.emit({ op: "pop" });
          this.emitThrowExpression(
            "Byteveil VM: cannot get private accessor without a getter",
          );
          return;
        }
        // 私有访问器：经 mangled 键在原型/类句柄上查找，宿主属性访问触发 getter。
        this.compileExpression(objectNode);
        const key = this.privMethodKey(p.privId);
        this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
        this.emit({ op: "push-const", value: key });
        this.emit({ op: "get-property" });
        return;
      }
      if (p.kind === "static") {
        // 静态私有字段为每类一份的模块槽，接收者无关。
        this.emit({ op: "get-priv-static", priv: p.privId });
        return;
      }
      this.compileExpression(objectNode);
      this.emit({ op: "get-priv", priv: p.privId, depth: p.depth ?? 0 });
      return;
    }
    this.compileExpression(objectNode);
    this.compileComputedKey(node);
    this.emit({ op: "get-property" });
  }

  compileComputedKey(node: Node): void {
    if (field(node, "computed") === true) {
      this.compileExpression(asNode(field(node, "property"))!);
    } else {
      const property = asNode(field(node, "property"))!;
      this.emit({ op: "push-const", value: String(field(property, "name")) });
    }
  }

  /**
   * 计算键并转成 property key，供后续读取与写回复用。
   *
   * get-property / set-property 会对传入的对象键各自做一次 ToPropertyKey；
   * 复合赋值、逻辑赋值与 ++/-- 复用同一个键读后写，必须把转换后的键缓存，
   * 否则带 toString 副作用的键会被转换两次。prepare-ref-key 先检查 base
   * 非空再做转换，保持 GetValue 的错误优先级（base 为 null 时抛 TypeError）。
   */
  compileReusablePropertyKey(node: Node, obj: number): void {
    if (field(node, "computed") !== true) {
      this.compileComputedKey(node);
      return;
    }
    // 栈顺序须为 [base, key]：prepare-ref-key 先弹出 key，再弹出 base 做空值检查。
    this.emit({ op: "load-local", binding: obj });
    this.compileComputedKey(node);
    this.emit({ op: "prepare-ref-key" });
  }

  compileCall(node: Node): void {
    const calleeNode = asNode(field(node, "callee"))!;
    const callee = unwrapChain(calleeNode);
    const args = field(node, "arguments");
    const list = Array.isArray(args) ? args : [];

    // 内联顶层 const 箭头函数调用：省掉每轮 CALL 的帧构建与句柄分派。
    if (
      callee.type === "Identifier" &&
      calleeNode.type === "Identifier" &&
      this.compileInlineArrowCall(node, calleeNode, list)
    ) {
      return;
    }

    // super(...args)：以当前 this 为接收者调用父构造（home.constructor）。
    if (callee.type === "Super") {
      this.emit({ op: "load-this" });
      this.emit({ op: "load-home" });
      this.emit({ op: "push-const", value: "constructor" });
      this.emit({ op: "get-property" });
      if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
        this.emitSuperConstructorSpreadCall(list);
      } else {
        for (const arg of list) this.compileExpression(asNode(arg)!);
        // super-call：调用父构造并传播当前 new.target。
        this.emit({ op: "super-call", argc: list.length });
      }
      // super() 的返回值即派生类构造器的新 this（原生基类会返回新建对象），
      // 回写到词法 this 绑定，供后续语句与字段初始化使用；同时保留栈值，
      // 因为 `super()` 作为表达式时其结果可被使用。
      if (this.analyzed.thisBinding !== undefined) {
        this.emit({ op: "dup" });
        this.emit({ op: "store-local", binding: this.analyzed.thisBinding });
        this.emit({ op: "dup" });
        this.emit({ op: "set-construct-result" });
      }
      return;
    }

    // super.x(...args)：this 为接收者，函数在 home 上查找。
    // 派生构造器中 super() 之前访问 super 属性同样抛 ReferenceError。
    if (
      callee.type === "MemberExpression" &&
      asNode(field(callee, "object"))?.type === "Super"
    ) {
      this.emit({ op: "super-check-this" });
      this.emit({ op: "load-this" });
      this.emit({ op: "load-home" });
      this.compileComputedKey(callee);
      this.emit({ op: "get-property" });
      if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
        this.emitSuperSpreadCall(list);
        return;
      }
      for (const arg of list) this.compileExpression(asNode(arg)!);
      this.emit({ op: "call", argc: list.length });
      return;
    }

    // 私有方法调用 this.#m(...args)：thisArg = 接收者，fn = 接收者[mangledKey]。
    if (
      callee.type === "MemberExpression" &&
      asNode(field(callee, "property"))?.type === "PrivateIdentifier"
    ) {
      const p = this.resolvePriv(
        String(field(asNode(field(callee, "property"))!, "name")),
      );
      if (p.kind === "method") {
        this.compileExpression(asNode(field(callee, "object"))!);
        const key = this.privMethodKey(p.privId);
        this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
        this.emit({ op: "dup" });
        this.emit({ op: "push-const", value: key });
        this.emit({ op: "get-property" });
        if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
          this.emitSuperSpreadCall(list);
          return;
        }
        for (const arg of list) this.compileExpression(asNode(arg)!);
        this.emit({ op: "call", argc: list.length });
        return;
      }
      if (p.kind === "accessor") {
        // 只有 setter 的私有访问器没有 [[Get]]：调用须抛 TypeError。
        if (p.getFnId === undefined) {
          this.compileExpression(asNode(field(callee, "object"))!);
          this.emit({ op: "pop" });
          this.emitThrowExpression(
            "Byteveil VM: cannot get private accessor without a getter",
          );
          return;
        }
        // 私有访问器调用 this.#x(...args)：先取 getter 结果，再以 this 为接收者调用。
        this.compileExpression(asNode(field(callee, "object"))!);
        const key = this.privMethodKey(p.privId);
        this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
        this.emit({ op: "dup" });
        this.emit({ op: "push-const", value: key });
        this.emit({ op: "get-property" });
        if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
          this.emitSuperSpreadCall(list);
          return;
        }
        for (const arg of list) this.compileExpression(asNode(arg)!);
        this.emit({ op: "call", argc: list.length });
        return;
      }
      // 私有字段也可能存放函数并被调用：`this.#f()`。先求值接收者作为 thisArg，
      // 再读取字段值（get-priv 自带品牌检查；静态字段为每类一份的模块槽）。
      if (p.kind === "static") {
        this.compileExpression(asNode(field(callee, "object"))!);
        this.emit({ op: "get-priv-static", priv: p.privId });
      } else {
        this.compileExpression(asNode(field(callee, "object"))!);
        this.emit({ op: "dup" });
        this.emit({ op: "get-priv", priv: p.privId, depth: p.depth ?? 0 });
      }
      if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
        this.emitSuperSpreadCall(list);
        return;
      }
      for (const arg of list) this.compileExpression(asNode(arg)!);
      this.emit({ op: "call", argc: list.length });
      return;
    }

    if (
      calleeNode.type === "ChainExpression" &&
      callee.type === "MemberExpression"
    ) {
      // 可选链结果作为调用目标：保留接收者（`(a?.b)()` 的 this 为 a），
      // 若链被短路则调用 undefined 并抛 TypeError。
      const exit = this.newBlock();
      const recv = this.newTemp();
      const fn = this.newTemp();

      this.compileChainNode(asNode(field(callee, "object"))!, exit.id);
      this.emit({ op: "store-local", binding: recv });
      if (field(callee, "optional") === true) {
        this.emitChainGuard(recv, exit.id);
      }
      this.emit({ op: "load-local", binding: recv });
      this.emit({ op: "dup" });
      this.compileComputedKey(callee);
      this.emit({ op: "get-property" });
      // 栈上为 [recv, fn]，先取出再按调用约定重新压入。
      this.emit({ op: "store-local", binding: fn });
      this.emit({ op: "store-local", binding: recv });

      // 主路径结束后再创建 end 块（保证代码布局顺序正确）。
      const end = this.newBlock();
      this.terminate({ op: "jump", target: end.id });

      this.start(exit.id);
      this.emit({ op: "push-undefined" });
      this.emit({ op: "store-local", binding: recv });
      this.emit({ op: "push-undefined" });
      this.emit({ op: "store-local", binding: fn });
      this.terminate({ op: "jump", target: end.id });

      this.start(end.id);
      this.emit({ op: "load-local", binding: recv });
      this.emit({ op: "load-local", binding: fn });
      for (const arg of list) this.compileExpression(asNode(arg)!);
      this.emit({ op: "call", argc: list.length });
      return;
    }

    const hasSpread = list.some((arg) => asNode(arg)?.type === "SpreadElement");
    let undefThis = false;
    if (callee.type === "MemberExpression") {
      this.compileExpression(asNode(field(callee, "object"))!);
      this.emit({ op: "dup" });
      this.compileComputedKey(callee);
      this.emit({ op: "get-property" });
    } else {
      // 其余调用目标（IIFE、间接 eval、链式调用结果等）按普通表达式编译，
      // this 为 undefined；成员表达式才需要绑定对象作为 receiver。
      // 非展开调用让 thisArg 直接由 CALL_UNDEF 携带，省去 PUSH_UNDEFINED 一次
      // 分发与压栈；展开调用走 Reflect.apply，仍需把 thisArg 放在栈上。
      // 实参个数超过 127 时不融合：CALL 操作数最高位要留给无 thisArg 标志。
      if (hasSpread || list.length > 0x7f) {
        this.emit({ op: "push-undefined" });
      } else {
        undefThis = true;
      }
      this.compileExpression(callee);
    }

    if (hasSpread) {
      // [thisArg, fn] → Reflect.apply(fn, thisArg, argsArray)
      const thisArg = this.newTemp();
      const fn = this.newTemp();
      this.emit({ op: "store-local", binding: fn });
      this.emit({ op: "store-local", binding: thisArg });
      this.emit({ op: "load-global", name: "Reflect" });
      this.emit({ op: "dup" });
      this.emit({ op: "push-const", value: "apply" });
      this.emit({ op: "get-property" });
      this.emit({ op: "load-local", binding: fn });
      this.emit({ op: "load-local", binding: thisArg });
      this.compileArgumentArray(list);
      this.emit({ op: "call", argc: 3 });
      return;
    }

    if (Array.isArray(args)) {
      for (const arg of args) this.compileExpression(asNode(arg)!);
    }
    this.emit(
      undefThis
        ? { op: "call", argc: list.length, undefThis: true }
        : { op: "call", argc: list.length },
    );
  }

  /** super 调用含展开参数：[thisArg, fn] → Reflect.apply(fn, thisArg, argsArray)。 */
  /** super(...args) 含展开：用 Reflect.construct 构造父类（传播 new.target）。 */
  emitSuperConstructorSpreadCall(args: unknown[]): void {
    // 栈顶为 [thisArg, fn]；先暂存 fn，再丢弃构造调用不需要的 thisArg。
    const fn = this.newTemp();
    this.emit({ op: "store-local", binding: fn });
    this.emit({ op: "pop" });
    this.emit({ op: "load-local", binding: fn });
    this.compileArgumentArray(args);
    this.emit({ op: "super-construct-spread" });
  }

  /** super.x(...args) / 私有方法调用含展开：Reflect.apply(fn, thisArg, argsArray)。 */
  emitSuperSpreadCall(args: unknown[]): void {
    const thisArg = this.newTemp();
    const fn = this.newTemp();
    this.emit({ op: "store-local", binding: fn });
    this.emit({ op: "store-local", binding: thisArg });
    this.emit({ op: "load-global", name: "Reflect" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "apply" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: fn });
    this.emit({ op: "load-local", binding: thisArg });
    this.compileArgumentArray(args);
    this.emit({ op: "call", argc: 3 });
  }

  /** 把参数列表编译为一个数组（栈顶），支持其中含 SpreadElement。 */
  compileArgumentArray(args: unknown[]): void {
    if (args.length === 1) {
      const only = asNode(args[0]);
      if (only?.type === "SpreadElement") {
        // 单个展开直接交给宿主原生展开，结果就是普通数组，无需裸数组收尾。
        this.compileExpression(asNode(field(only, "argument"))!);
        this.emit({ op: "spread-to-array" });
        return;
      }
    }
    const arr = this.newTemp();
    // 内部构建期用裸数组（原型链截断）：逐元素写入直接下标赋值即可，
    // 不会触发原型链上的数字 setter / 只读属性；完成后恢复为普通数组。
    this.emit({ op: "new-bare-array" });
    this.emit({ op: "store-local", binding: arr });
    for (const arg of args) {
      const node = asNode(arg);
      if (node?.type === "SpreadElement") {
        // 原生展开到普通数组后直接追加到裸目标；一次指令完成整个展开，
        // 消除逐元素字节码循环与迭代器协议反射开销。
        this.emit({ op: "load-local", binding: arr });
        this.compileExpression(asNode(field(node, "argument"))!);
        this.emit({ op: "spread-append" });
      } else {
        this.emit({ op: "load-local", binding: arr });
        if (node) this.compileExpression(node);
        else this.emit({ op: "push-undefined" });
        this.emit({ op: "array-push" });
      }
    }
    this.emit({ op: "load-local", binding: arr });
    this.emit({ op: "finalize-array" });
  }

  /**
   * 在表达式位置必然抛出 TypeError：运行时进入 throw 块，另建一个不可达的
   * 继续块承载后续指令（如 return 的 RETURN），避免「块被终止两次」。
   */
  override emitThrowExpression(message: string, errorName = "TypeError"): void {
    const throwBlock = this.newBlock();
    const contBlock = this.newBlock();
    this.emit({ op: "push-const", value: true });
    this.terminate({
      op: "branch",
      then: throwBlock.id,
      else: contBlock.id,
    });

    this.start(throwBlock.id);
    this.emit({ op: "load-global", name: errorName });
    this.emit({ op: "push-const", value: message });
    this.emit({ op: "construct", argc: 1 });
    this.terminate({ op: "throw" });

    // 不可达：仅为编译期后续指令提供落点，并保持表达式栈平衡。
    this.start(contBlock.id);
    this.emit({ op: "push-undefined" });
  }

  /**
   * 栈顶是匿名函数 / 类时，按宿主语义设置其推导出的 name，再把值留在栈顶。
   * name 属性可配置，直接用 defineProperty 覆盖运行时写入的 <anonymous>。
   *
   * 类表达式可能自带静态 name 方法 / 字段 / 访问器，规范要求 HasOwnProperty
   * 时不再推断名称；只覆盖自动生成、writable=false 的 name 描述符。
   */
  /**
   * 编译会做 NamedEvaluation 的匿名函数 / 类表达式。
   *
   * 匿名类表达式与匿名函数不同：它的 name 在类定义求值期间就要可见（静态字段
   * 初始化器读 `this.name`），所以推断名必须提前交给 compileClass；函数 / 箭头
   * 函数在求值结束后补名即可。name 为 undefined 表示不推断（保持空名）。
   */
  override compileNamedExpression(node: Node, name: string | undefined): void {
    if (name === undefined) {
      this.compileExpression(node);
      return;
    }
    if (node.type === "ClassExpression" && isAnonymousFunctionLike(node)) {
      this.classNameInfer = name;
    }
    this.compileExpression(node);
    this.classNameInfer = undefined;
    if (isAnonymousFunctionLike(node)) this.emitSetFunctionName(name);
  }

  emitSetFunctionName(name: string): void {
    // 名称在编译期已确定，直接交给运行时专用指令，不展开反射调用。
    this.emit({ op: "set-function-name", value: name });
  }

  /**
   * 由运行时属性键（字符串 / 数字 / Symbol）推导 name。
   *
   * 依据 SetFunctionName：Symbol 键取 `[description]`（无描述为空串），
   * 其余键取 ToString(key)；访问器再加 `get ` / `set ` 前缀。
   * 计算属性键的值只能在运行时得到，因此这里生成相应 IR。
   */
  emitSetFunctionNameFromKey(key: BindingId, prefix?: "get" | "set"): void {
    // 键值只能在运行时得到，但名称推导与写入合并为一条指令由运行时内建完成，
    // 不再展开 String() / Symbol.description / Object.defineProperty 等反射调用。
    const fn = this.newTemp();
    this.emit({ op: "store-local", binding: fn });
    this.emit({ op: "load-local", binding: fn });
    this.emit({ op: "set-function-name-key", key, prefix });
  }

  /**
   * 依据现有 name 描述符决定是否覆盖为给定名称，最后把函数值留在栈顶。
   * 仅当没有自有 name（undefined）或其为自动生成的 writable=false 时才覆盖，
   * 从而保留类 / 对象上用户显式定义的静态 name 成员。
   */
  emitApplyFunctionName(fn: BindingId, name: BindingId): void {
    const desc = this.newTemp();
    this.emit({ op: "load-global", name: "Object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "getOwnPropertyDescriptor" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: fn });
    this.emit({ op: "push-const", value: "name" });
    this.emit({ op: "call", argc: 2 });
    this.emit({ op: "store-local", binding: desc });

    const setNameBlock = this.newBlock();
    const checkBlock = this.newBlock();
    const skipBlock = this.newBlock();
    const endBlock = this.newBlock();

    // desc === undefined：没有自有 name，可以写入推断名。
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "push-undefined" });
    this.emit({ op: "binary", operator: "===" });
    this.terminate({
      op: "branch",
      then: setNameBlock.id,
      else: checkBlock.id,
    });

    // 自动生成的 name 描述符 writable=false；用户静态成员 / 访问器的
    // writable 为 true 或 undefined，此时保留原定义。
    this.start(checkBlock.id);
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "push-const", value: "writable" });
    this.emit({ op: "get-property" });
    this.emit({ op: "push-const", value: false });
    this.emit({ op: "binary", operator: "===" });
    this.terminate({
      op: "branch",
      then: setNameBlock.id,
      else: skipBlock.id,
    });

    this.start(setNameBlock.id);
    this.emit({ op: "load-global", name: "Object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "defineProperty" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: fn });
    this.emit({ op: "push-const", value: "name" });

    this.emit({ op: "new-object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "value" });
    this.emit({ op: "load-local", binding: name });
    this.emit({ op: "set-property" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "configurable" });
    this.emit({ op: "push-const", value: true });
    this.emit({ op: "set-property" });

    this.emit({ op: "call", argc: 3 });
    this.emit({ op: "pop" }); // load-global 的 dup 会留下一个 Object
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(skipBlock.id);
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(endBlock.id);
    this.emit({ op: "load-local", binding: fn });
  }

  /** 压入成员名：计算名从类定义作用域的临时绑定加载，否则压入字符串常量。 */
  emitKeyName(
    info: ClassInfo,
    name: string,
    computedIndex: number | undefined,
  ): void {
    if (computedIndex !== undefined) {
      this.loadBinding(info.computedKeys[computedIndex]!.binding, 0);
    } else {
      this.emit({ op: "push-const", value: name });
    }
  }

  compileNew(node: Node): void {
    this.compileExpression(asNode(field(node, "callee"))!);
    const args = field(node, "arguments");
    const list = Array.isArray(args) ? args : [];

    if (list.some((arg) => asNode(arg)?.type === "SpreadElement")) {
      // new C(...args) → Reflect.construct(C, argsArray)
      const fn = this.newTemp();
      this.emit({ op: "store-local", binding: fn });
      this.emit({ op: "load-global", name: "Reflect" });
      this.emit({ op: "dup" });
      this.emit({ op: "push-const", value: "construct" });
      this.emit({ op: "get-property" });
      this.emit({ op: "load-local", binding: fn });
      this.compileArgumentArray(list);
      this.emit({ op: "call", argc: 2 });
      return;
    }

    for (const arg of list) this.compileExpression(asNode(arg)!);
    this.emit({ op: "construct", argc: list.length });
  }

  compileArray(node: Node): void {
    const elements = field(node, "elements");
    const list = Array.isArray(elements) ? elements : [];
    // 稠密字面量：元素依次求值入栈，MAKE_ARRAY 一次成型。
    // 省掉逐元素的索引常量与数组局部读写；空位 / 展开走下面各自路径。
    const dense = list.every((e) => {
      const el = asNode(e);
      return el !== undefined && el.type !== "SpreadElement";
    });
    if (dense) {
      for (const el of list) this.compileExpression(asNode(el)!);
      this.emit({ op: "make-array", count: list.length });
      return;
    }
    if (list.some((e) => asNode(e)?.type === "SpreadElement")) {
      // 含展开：用 append 方式（空洞转 undefined，可接受）。
      this.compileArgumentArray(list);
      return;
    }
    // 含空位：预分配长度，按索引设置非空元素（保留空洞 / elision）。
    const arr = this.newTemp();
    this.emit({ op: "new-array", length: list.length });
    this.emit({ op: "store-local", binding: arr });
    for (let i = 0; i < list.length; i++) {
      const el = asNode(list[i]);
      if (!el) continue; // 空洞
      this.emit({ op: "load-local", binding: arr });
      this.emit({ op: "push-const", value: i });
      this.compileExpression(el);
      // 数组元素用 CreateDataProperty，不是 [[Set]]：原型上的只读属性或
      // setter 不能阻止字面量创建自有元素。
      this.emit({ op: "define-field" });
    }
    this.emit({ op: "load-local", binding: arr });
  }

  /** 判断对象字面量是否可以安全地并进外层展开：仅静态键的纯数据属性。 */
  isPlainSpreadLiteral(node: Node): boolean {
    const properties = field(node, "properties");
    if (!Array.isArray(properties)) return false;
    for (const property of properties) {
      const p = asNode(property);
      if (!p || p.type !== "Property") return false;
      if (field(p, "computed") === true) return false;
      if (String(field(p, "kind")) !== "init") return false;
      const keyNode = asNode(field(p, "key"));
      if (!keyNode) return false;
      const keyName =
        keyNode.type === "Identifier"
          ? String(field(keyNode, "name"))
          : keyNode.type === "Literal"
            ? String(field(keyNode, "value"))
            : undefined;
      if (keyName === undefined || keyName === "__proto__") return false;
      // 展开 / 方法 / 匿名函数命名推断都依赖原字面量上下文，保守排除值中的
      // 跨作用域节点；普通表达式与已命名函数可直接并入。
      const valueNode = asNode(field(p, "value"));
      if (valueNode && isAnonymousFunctionLike(valueNode)) return false;
      if (field(p, "method") === true) return false;
    }
    return true;
  }

  compileObject(node: Node): void {
    const properties = field(node, "properties");
    const rawProps = Array.isArray(properties) ? properties : [];
    /**
     * 展开源是纯数据属性的对象字面量时，可在编译期把属性直接并进外层字面量。
     * 值仍按原求值顺序编译，键顺序与重复键覆盖规则和运行时复制一致；
     * 只排除展开、计算键、访问器与 __proto__（这些有特殊的求值顺序或原型语义）。
     */
    const props: Node[] = [];
    for (const property of rawProps) {
      const p = asNode(property);
      if (!p) continue;
      const arg =
        p.type === "SpreadElement" ? asNode(field(p, "argument")) : undefined;
      if (
        p.type === "SpreadElement" &&
        arg?.type === "ObjectExpression" &&
        this.isPlainSpreadLiteral(arg)
      ) {
        const inner = field(arg, "properties");
        if (Array.isArray(inner)) {
          for (const ip of inner) {
            const ipNode = asNode(ip);
            if (ipNode) props.push(ipNode);
          }
        }
        continue;
      }
      props.push(p);
    }
    // 静态键的纯数据属性：key/value 成对压栈后由 MAKE_OBJECT 一次成型。
    // 省掉每个属性的键临时槽与 define-field 往返；计算键、访问器、方法、
    // 展开、匿名函数名称推断和 __proto__ 仍需走下面的逐属性路径。
    const compact = props.every((property) => {
      const p = asNode(property);
      if (!p || p.type !== "Property") return false;
      if (field(p, "computed") === true) return false;
      if (String(field(p, "kind")) !== "init") return false;
      const keyNode = asNode(field(p, "key"));
      const keyName = keyNode
        ? keyNode.type === "Identifier"
          ? String(field(keyNode, "name"))
          : String(field(keyNode, "value"))
        : undefined;
      if (keyName === undefined || keyName === "__proto__") return false;
      const valueNode = asNode(field(p, "value"));
      return !(valueNode && isAnonymousFunctionLike(valueNode));
    });
    if (compact) {
      // 静态键对象字面量：键在构建期已知并按 ToPropertyKey 归一化为字符串，
      // 直接随 MAKE_OBJECT_KEYS 指令编码；只需按原顺序求值并压入各属性值。
      const keys: string[] = [];
      for (const property of props) {
        const p = asNode(property)!;
        const keyNode = asNode(field(p, "key"))!;
        keys.push(
          keyNode.type === "Identifier"
            ? String(field(keyNode, "name"))
            : String(field(keyNode, "value")),
        );
        const valueNode = asNode(field(p, "value"));
        if (valueNode) this.compileExpression(valueNode);
        else this.emit({ op: "push-undefined" });
      }
      if (keys.length === 0) {
        this.emit({ op: "make-object", count: 0 });
      } else {
        this.emit({ op: "make-object-keys", keys });
      }
      return;
    }
    // 单属性计算键方法字面量 `{ [key]() {} }`：折叠为一条超指令，一次完成键转换、
    // 方法命名创建与对象拼装（如 using 资源对象的热路径形态）。
    if (rawProps.length === 1) {
      const only = asNode(rawProps[0]);
      const valueNode =
        only?.type === "Property" ? asNode(field(only, "value")) : undefined;
      if (
        only?.type === "Property" &&
        field(only, "computed") === true &&
        String(field(only, "kind")) === "init" &&
        field(only, "method") === true &&
        valueNode?.type === "FunctionExpression"
      ) {
        const fnId = this.compileFunctionExpression(valueNode);
        this.compileExpression(asNode(field(only, "key"))!);
        if (functionContainsSuper(valueNode as FunctionLikeNode)) {
          this.emit({ op: "load-dynamic-home" });
        } else {
          this.emit({ op: "push-undefined" });
        }
        this.emit({ op: "make-object-method", function: fnId });
        return;
      }
    }
    // 含计算键 / 方法 / 匿名函数的数据属性字面量：仍可先按序求值键值对，
    // 再交给 MAKE_OBJECT 用计算键字面量一次成型，避开逐属性 defineProperty。
    // 访问器、不可扁平化的展开、非计算的 __proto__ 保留下面的通用路径。
    const pairCompact = props.every((property) => {
      const p = asNode(property);
      if (!p || p.type !== "Property") return false;
      if (String(field(p, "kind")) !== "init") return false;
      if (field(p, "computed") === true) return true;
      const keyNode = asNode(field(p, "key"));
      if (!keyNode) return false;
      const keyName =
        keyNode.type === "Identifier"
          ? String(field(keyNode, "name"))
          : String(field(keyNode, "value"));
      return keyName !== "__proto__";
    });
    if (pairCompact) {
      for (const property of props) {
        const p = asNode(property)!;
        const computed = field(p, "computed") === true;
        const keyNode = asNode(field(p, "key"))!;
        let keyBinding: BindingId | undefined;
        if (computed) {
          this.compileExpression(keyNode);
          this.emit({ op: "to-property-key" });
          keyBinding = this.newTemp();
          this.emit({ op: "store-local", binding: keyBinding });
        }
        const valueNode = asNode(field(p, "value"));
        const isMethod = field(p, "method") === true;
        let methodNamed = false;
        if (valueNode && isMethod && valueNode.type === "FunctionExpression") {
          const fnId = this.compileFunctionExpression(valueNode);
          if (functionContainsSuper(valueNode as FunctionLikeNode)) {
            this.emit({ op: "load-dynamic-home" });
          } else {
            this.emit({ op: "push-undefined" });
          }
          if (computed) {
            this.emit({
              op: "make-method",
              function: fnId,
              nameKey: keyBinding!,
            });
            methodNamed = true;
          } else {
            // 静态键方法的最终名已由分析期写入函数元数据，创建即正确，无需改名。
            this.emit({ op: "make-method", function: fnId });
            methodNamed = true;
          }
        } else if (valueNode) {
          this.compileExpression(valueNode);
        } else {
          this.emit({ op: "push-undefined" });
        }
        if (valueNode && isAnonymousFunctionLike(valueNode) && !methodNamed) {
          if (computed) {
            // 计算键值只能在运行期得到，仍需按键推导函数名。
            this.emitSetFunctionNameFromKey(keyBinding!);
          } else if (valueNode.type === "ClassExpression") {
            // 匿名类表达式的推断名不在函数元数据里，仍需显式补名。
            const keyName =
              keyNode.type === "Identifier"
                ? String(field(keyNode, "name"))
                : String(field(keyNode, "value"));
            this.emit({ op: "set-function-name", value: keyName });
          }
        }
        const valTemp = this.newTemp();
        this.emit({ op: "store-local", binding: valTemp });
        if (computed) {
          this.emit({ op: "load-local", binding: keyBinding! });
        } else {
          const key =
            keyNode.type === "Identifier"
              ? String(field(keyNode, "name"))
              : (field(keyNode, "value") as never);
          this.emit({ op: "push-const", value: key });
        }
        this.emit({ op: "load-local", binding: valTemp });
      }
      this.emit({ op: "make-object", count: props.length });
      return;
    }
    const obj = this.newTemp();
    this.emit({ op: "new-object" });
    this.emit({ op: "store-local", binding: obj });
    // 对象字面量里的访问器会创建自有访问器属性；后续同名数据属性必须用
    // CreateDataProperty（defineProperty）覆盖，不能走 [[Set]] 触发 setter。
    const accessorKeys = new Set<string>();
    if (Array.isArray(properties)) {
      for (const property of properties) {
        const prop = asNode(property);
        if (!prop) continue;
        if (prop.type === "SpreadElement") {
          // 对象展开：专用指令按 CopyDataProperties 语义复制，不再每轮查找全局 Object.assign。
          this.emit({ op: "load-local", binding: obj });
          this.compileExpression(asNode(field(prop, "argument"))!);
          this.emit({ op: "copy-data-to" });
          continue;
        }
        if (prop.type !== "Property") {
          throw new Error("IR build error: unsupported object property type");
        }
        const kind = String(field(prop, "kind"));
        // 键只求值一次，存入临时槽。
        const key = this.newTemp();
        let staticKeyName: string | undefined;
        if (field(prop, "computed") === true) {
          this.compileExpression(asNode(field(prop, "key"))!);
          // 计算键在求值 value 之前完成 ToPropertyKey。
          this.emit({ op: "to-property-key" });
        } else {
          const keyNode = asNode(field(prop, "key"))!;
          if (keyNode.type === "Identifier") {
            staticKeyName = String(field(keyNode, "name"));
            this.emit({ op: "push-const", value: staticKeyName });
          } else {
            staticKeyName = String(field(keyNode, "value"));
            this.emit({
              op: "push-const",
              value: field(keyNode, "value") as never,
            });
          }
        }
        this.emit({ op: "store-local", binding: key });

        if (kind !== "init") {
          if (staticKeyName !== undefined) accessorKeys.add(staticKeyName);
          // getter / setter：构造访问器描述符后交给 Object.defineProperty。
          // 先创建描述符对象，再编译函数表达式（产生闭包/访问器），再设置描述符属性。
          this.emit({ op: "new-object" });
          this.emit({ op: "dup" });
          this.emit({ op: "push-const", value: kind });
          const valueNode = asNode(field(prop, "value"))!;
          const fnId = this.compileFunctionExpression(valueNode);
          const needsDynamicHome = functionContainsSuper(
            valueNode as FunctionLikeNode,
          );
          if (needsDynamicHome) {
            // 对象字面量访问器中的 super：需动态解析 home（当前 this 的原型）。
            this.emit({ op: "load-dynamic-home" });
          } else {
            // MAKE_METHOD 会消费一个 home 值；无 super 时不需要 home。
            this.emit({ op: "push-undefined" });
          }
          // 访问器创建即带最终名：计算键按运行期键推导，静态键取分析期元数据名。
          if (staticKeyName === undefined) {
            this.emit({
              op: "make-method",
              function: fnId,
              nameKey: key,
              namePrefix: kind as "get" | "set",
            });
          } else {
            this.emit({ op: "make-method", function: fnId });
          }
          this.emit({ op: "set-property" });
          this.emit({ op: "dup" });
          this.emit({ op: "push-const", value: "enumerable" });
          this.emit({ op: "push-const", value: true });
          this.emit({ op: "set-property" });
          this.emit({ op: "dup" });
          this.emit({ op: "push-const", value: "configurable" });
          this.emit({ op: "push-const", value: true });
          this.emit({ op: "set-property" });
          const desc = this.newTemp();
          this.emit({ op: "store-local", binding: desc });
          this.emit({ op: "load-global", name: "Object" });
          this.emit({ op: "dup" });
          this.emit({ op: "push-const", value: "defineProperty" });
          this.emit({ op: "get-property" });
          this.emit({ op: "load-local", binding: obj });
          this.emit({ op: "load-local", binding: key });
          this.emit({ op: "load-local", binding: desc });
          this.emit({ op: "call", argc: 3 });
          this.emit({ op: "pop" });
          continue;
        }
        const valueNode = asNode(field(prop, "value"));
        const isMethod = field(prop, "method") === true;
        const isComputed = field(prop, "computed") === true;
        const forceDefine =
          staticKeyName !== undefined &&
          staticKeyName !== "__proto__" &&
          accessorKeys.has(staticKeyName);
        if (isComputed || forceDefine) {
          // 计算属性：用 Object.defineProperty 创建自有属性，避免触发 __proto__ 设置器等。
          // 先编译值并存入临时槽。
          let methodNamed = false;
          if (
            valueNode &&
            isMethod &&
            valueNode.type === "FunctionExpression"
          ) {
            const fnId = this.compileFunctionExpression(valueNode);
            const needsDynamicHome = functionContainsSuper(
              valueNode as FunctionLikeNode,
            );
            if (needsDynamicHome) {
              this.emit({ op: "load-dynamic-home" });
            } else {
              // 不使用 super 的方法不需要 home；MAKE_METHOD 仍会消费一个值。
              this.emit({ op: "push-undefined" });
            }
            // 计算键方法创建时直接带最终名称；静态键名来自分析期元数据。
            if (isComputed) {
              this.emit({ op: "make-method", function: fnId, nameKey: key });
            } else {
              this.emit({ op: "make-method", function: fnId });
            }
            methodNamed = true;
          } else if (valueNode) {
            this.compileExpression(valueNode);
          }
          if (valueNode && isAnonymousFunctionLike(valueNode) && !methodNamed) {
            if (isComputed) {
              this.emitSetFunctionNameFromKey(key);
            } else if (valueNode.type === "ClassExpression") {
              this.emitSetFunctionName(staticKeyName!);
            }
          }
          // 先收起值，再按 [obj, key, value] 顺序压栈交给专用指令，
          // 省掉逐字段拼装描述符对象与被改写的全局 Object。
          const valTemp = this.newTemp();
          this.emit({ op: "store-local", binding: valTemp });
          this.emit({ op: "load-local", binding: obj });
          this.emit({ op: "load-local", binding: key });
          this.emit({ op: "load-local", binding: valTemp });
          this.emit({ op: "define-data-property" });
          continue;
        }
        this.emit({ op: "load-local", binding: obj });
        this.emit({ op: "load-local", binding: key });
        if (valueNode && isMethod && valueNode.type === "FunctionExpression") {
          // 对象字面量简写方法：检查是否包含 super。
          const fnId = this.compileFunctionExpression(valueNode);
          const needsDynamicHome = functionContainsSuper(
            valueNode as FunctionLikeNode,
          );
          if (needsDynamicHome) {
            this.emit({ op: "load-dynamic-home" });
          } else {
            // 不使用 super 的方法不需要 home；MAKE_METHOD 仍会消费一个值。
            this.emit({ op: "push-undefined" });
          }
          // 方法简写始终创建非构造器句柄（无自有 prototype）。
          this.emit({ op: "make-method", function: fnId });
        } else if (valueNode) {
          this.compileExpression(valueNode);
        }
        if (
          staticKeyName !== "__proto__" &&
          valueNode &&
          isAnonymousFunctionLike(valueNode) &&
          valueNode.type === "ClassExpression"
        ) {
          // 普通函数 / 方法名的推断已写入函数元数据，无需改名；
          // 只有匿名类表达式的句柄需要在这里补名。
          this.emit({ op: "set-function-name", value: staticKeyName });
        }
        if (
          staticKeyName === "__proto__" &&
          isMethod !== true &&
          field(prop, "shorthand") !== true
        ) {
          // 字面量里的 `__proto__: v` 是设置原型，不是创建属性；
          // 简写 `{__proto__}` 与方法 `{__proto__(){}}` 都是普通属性。
          const vTemp = this.newTemp();
          this.emit({ op: "store-local", binding: vTemp });
          this.emit({ op: "pop" });
          // 此前压栈的 obj 仍在栈上，只需补上值；重复加载 obj 会让外层
          // MAKE_OBJECT / MAKE_ARRAY 错位消费栈值。
          this.emit({ op: "load-local", binding: vTemp });
          // 原始值不改变原型，也不创建属性。
          this.emit({ op: "set-proto-literal" });
        } else {
          // 数据属性用 CreateDataProperty，原型上的只读属性或 setter 不影响。
          this.emit({ op: "define-field" });
        }
      }
    }
    this.emit({ op: "load-local", binding: obj });
  }

  /** 模板元素文本：优先 cooked，缺失时回退 raw。 */
  /** 模板对象的 cooked 值：非法转义序列 cooked 为 null，应得到 undefined。 */
  quasiCooked(node: Node): string | undefined {
    const value = field(node, "value") as
      { cooked?: unknown; raw?: unknown } | undefined;
    if (!value) return "";
    if (value.cooked === null || value.cooked === undefined) return undefined;
    return String(value.cooked);
  }

  quasiText(node: Node, raw = false): string {
    const value = field(node, "value") as
      { cooked?: unknown; raw?: unknown } | undefined;
    if (!value) return "";
    const text = raw ? value.raw : (value.cooked ?? value.raw);
    return text === null || text === undefined ? "" : String(text);
  }

  compileTemplateLiteral(node: Node): void {
    const quasis = field(node, "quasis");
    const expressions = field(node, "expressions");
    const qs = Array.isArray(quasis) ? quasis : [];
    const ex = Array.isArray(expressions) ? expressions : [];
    // 直接按左折叠顺序生成 `q0 + e0 + q1 + e1 + ... + qn`：
    // 省掉原先每段 quasi 的 `"" +` 和每个插值的 `+ ""` 空串拼接，
    // 同时保持插值从左到右求值与 ToPrimitive(default) 提示不变；
    // 全常量模板随后由常量折叠合成单条 push-const。
    const firstText = qs[0] ? this.quasiText(asNode(qs[0])!) : "";
    this.emit({ op: "push-const", value: firstText });
    for (let i = 0; i < ex.length; i += 1) {
      this.compileExpression(asNode(ex[i])!);
      this.emit({ op: "binary", operator: "+" });
      const next = qs[i + 1] ? asNode(qs[i + 1]) : undefined;
      const text = next ? this.quasiText(next) : "";
      // 空 quasi 对已是字符串累加器的结果无影响，直接跳过。
      if (text !== "") {
        this.emit({ op: "push-const", value: text });
        this.emit({ op: "binary", operator: "+" });
      }
    }
  }

  compileTaggedTemplate(node: Node): void {
    const tag = asNode(field(node, "tag"))!;
    const quasi = asNode(field(node, "quasi"))!;

    // [thisArg, tag]：成员标签保留接收者，其余 this 为 undefined。
    if (tag.type === "MemberExpression") {
      // 保留接收者作为 this（GET_PROPERTY 会消费对象与键）。
      this.compileExpression(asNode(field(tag, "object"))!);
      this.emit({ op: "dup" });
      this.compileComputedKey(tag);
      this.emit({ op: "get-property" });
    } else {
      this.emit({ op: "push-undefined" });
      this.compileExpression(tag);
    }

    // 模板对象按 TemplateLiteral 的源码位置缓存；链式 tag 的父节点 start 相同，
    // 必须用 quasi 自身的 start 才能区分每个模板站点。
    const site = Number(field(quasi, "start") ?? 0);
    this.emit({ op: "load-template-cache", site });
    this.emit({ op: "dup" });
    this.emit({ op: "push-undefined" });
    this.emit({ op: "binary", operator: "===" });
    const buildBlock = this.newBlock();
    const cachedBlock = this.newBlock();
    this.terminate({
      op: "branch",
      then: buildBlock.id,
      else: cachedBlock.id,
    });

    this.start(buildBlock.id);
    this.emit({ op: "pop" }); // 丢弃缓存未命中的 undefined
    const quasis = field(quasi, "quasis");
    const qs = Array.isArray(quasis) ? quasis : [];
    // cooked / raw 都是定长稠密数组：文本直接压栈后由 MAKE_ARRAY 一次成型，
    // 省掉逐元素的索引常量与 dup / set-property 往返。
    for (const item of qs) {
      const q = asNode(item);
      const cooked = q ? this.quasiCooked(q) : "";
      if (cooked === undefined) this.emit({ op: "push-undefined" });
      else this.emit({ op: "push-const", value: cooked });
    }
    this.emit({ op: "make-array", count: qs.length });
    for (const item of qs) {
      const q = asNode(item);
      this.emit({ op: "push-const", value: q ? this.quasiText(q, true) : "" });
    }
    this.emit({ op: "make-array", count: qs.length });
    this.emit({ op: "make-template-object" });
    this.emit({ op: "store-template-cache", site });
    const templateEnd = this.newBlock();
    this.terminate({ op: "jump", target: templateEnd.id });

    this.start(cachedBlock.id);
    this.terminate({ op: "jump", target: templateEnd.id });
    this.start(templateEnd.id);

    const expressions = field(quasi, "expressions");
    const ex = Array.isArray(expressions) ? expressions : [];
    for (const item of ex) this.compileExpression(asNode(item)!);
    this.emit({ op: "call", argc: ex.length + 1 });
  }

  /** 可选链：任一可选环节为 null/undefined 时整条链求值为 undefined。 */
  compileChain(node: Node): void {
    const expr = asNode(field(node, "expression"))!;
    // 先编译主路径，再创建 end 块，保证主路径在代码布局中位于 exit 之前。
    const exit = this.newBlock();
    this.compileChainNode(expr, exit.id);
    const result = this.newTemp();
    this.emit({ op: "store-local", binding: result });

    const end = this.newBlock();
    this.terminate({ op: "jump", target: end.id });

    this.start(exit.id);
    this.emit({ op: "push-undefined" });
    this.emit({ op: "store-local", binding: result });
    this.terminate({ op: "jump", target: end.id });

    this.start(end.id);
    this.emit({ op: "load-local", binding: result });
  }

  /** 值为 null/undefined 时跳到 exit（短路）。 */
  emitChainGuard(binding: BindingId, exit: BlockId): void {
    const cont = this.newBlock();
    this.emit({ op: "load-local", binding });
    this.emit({ op: "push-const", value: null });
    this.emit({ op: "binary", operator: "==" });
    this.terminate({ op: "branch", then: exit, else: cont.id });
    this.start(cont.id);
  }

  /** 编译可选链中的一环（成员访问 / 调用），短路时跳到 exit。 */
  compileChainNode(node: Node, exit: BlockId): void {
    if (node.type === "MemberExpression") {
      // super.x 作为链的基值（super.a?.c）：super 不是普通表达式，直接按
      // 父原型属性读取编译，receiver 为当前 this。
      if (asNode(field(node, "object"))?.type === "Super") {
        this.emit({ op: "super-check-this" });
        this.emit({ op: "load-home" });
        this.compileComputedKey(node);
        this.emit({ op: "super-get" });
        return;
      }
      this.compileChainNode(asNode(field(node, "object"))!, exit);
      if (field(node, "optional") === true) {
        const base = this.newTemp();
        this.emit({ op: "store-local", binding: base });
        this.emitChainGuard(base, exit);
        this.emit({ op: "load-local", binding: base });
      }
      const propertyNode = asNode(field(node, "property"));
      if (propertyNode?.type === "PrivateIdentifier") {
        // 可选链中的私有成员：按私有访问语义编译（品牌检查 / 私有槽读取）。
        const p = this.resolvePriv(String(field(propertyNode, "name")));
        if (p.kind === "method") {
          const key = this.privMethodKey(p.privId);
          this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
          this.emit({ op: "push-const", value: key });
          this.emit({ op: "get-property" });
          return;
        }
        if (p.kind === "accessor") {
          const key = this.privMethodKey(p.privId);
          this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
          this.emit({ op: "push-const", value: key });
          this.emit({ op: "get-property" });
          return;
        }
        if (p.kind === "static") {
          this.emit({ op: "pop" });
          this.emit({ op: "get-priv-static", priv: p.privId });
          return;
        }
        this.emit({ op: "get-priv", priv: p.privId, depth: p.depth ?? 0 });
        return;
      }
      this.compileComputedKey(node);
      this.emit({ op: "get-property" });
      return;
    }
    if (node.type === "CallExpression") {
      this.compileChainCall(node, exit);
      return;
    }
    this.compileExpression(node);
  }

  compileChainCall(node: Node, exit: BlockId): void {
    const callee = unwrapChain(asNode(field(node, "callee"))!);
    const args = field(node, "arguments");
    const list = Array.isArray(args) ? args : [];
    const optional = field(node, "optional") === true;
    const spread = list.some((arg) => asNode(arg)?.type === "SpreadElement");
    const thisArg = this.newTemp();
    const fn = this.newTemp();

    // super()?.x：super 构造调用的结果作为可选链的基值，与 compileCall 的
    // 普通 super() 路径一致（回写 this 与构造结果）。
    if (callee.type === "Super") {
      this.emit({ op: "load-this" });
      this.emit({ op: "load-home" });
      this.emit({ op: "push-const", value: "constructor" });
      this.emit({ op: "get-property" });
      if (spread) {
        this.emitSuperConstructorSpreadCall(list);
      } else {
        for (const arg of list) this.compileExpression(asNode(arg)!);
        this.emit({ op: "super-call", argc: list.length });
      }
      if (this.analyzed.thisBinding !== undefined) {
        this.emit({ op: "dup" });
        this.emit({ op: "store-local", binding: this.analyzed.thisBinding });
        this.emit({ op: "dup" });
        this.emit({ op: "set-construct-result" });
      }
      return;
    }

    if (callee.type === "MemberExpression") {
      // super.x?.()：接收者是当前 this，方法从 home 上查找。
      if (asNode(field(callee, "object"))?.type === "Super") {
        this.emit({ op: "super-check-this" });
        this.emit({ op: "load-this" });
        this.emit({ op: "store-local", binding: thisArg });
        this.emit({ op: "load-home" });
        this.compileComputedKey(callee);
        this.emit({ op: "get-property" });
        this.emit({ op: "store-local", binding: fn });
      } else {
        // 方法调用：先求接收者，再取方法；`a?.b()` 的短路检查在取属性之前。
        this.compileChainNode(asNode(field(callee, "object"))!, exit);
        this.emit({ op: "store-local", binding: thisArg });
        if (field(callee, "optional") === true) {
          this.emitChainGuard(thisArg, exit);
        }
        this.emit({ op: "load-local", binding: thisArg });
        this.emit({ op: "dup" });
        this.compileComputedKey(callee);
        this.emit({ op: "get-property" });
        // 栈上为 [recv, fn]，先取出再按调用约定重新压入。
        this.emit({ op: "store-local", binding: fn });
        this.emit({ op: "store-local", binding: thisArg });
      }
    } else {
      this.emit({ op: "push-undefined" });
      this.emit({ op: "store-local", binding: thisArg });
      this.compileChainNode(callee, exit);
      this.emit({ op: "store-local", binding: fn });
    }

    if (optional) this.emitChainGuard(fn, exit);

    if (spread) {
      this.emit({ op: "load-global", name: "Reflect" });
      this.emit({ op: "dup" });
      this.emit({ op: "push-const", value: "apply" });
      this.emit({ op: "get-property" });
      this.emit({ op: "load-local", binding: fn });
      this.emit({ op: "load-local", binding: thisArg });
      this.compileArgumentArray(list);
      this.emit({ op: "call", argc: 3 });
      return;
    }

    this.emit({ op: "load-local", binding: thisArg });
    this.emit({ op: "load-local", binding: fn });
    for (const arg of list) this.compileExpression(asNode(arg)!);
    this.emit({ op: "call", argc: list.length });
  }

  compileYield(node: Node): void {
    if (field(node, "delegate") === true) {
      // yield* iterable：委托给可迭代对象，逐个产出，表达式值为迭代器返回值。
      this.compileExpression(asNode(field(node, "argument"))!);
      this.emit({ op: "yield-delegate" });
      return;
    }
    const argument = asNode(field(node, "argument"));
    if (argument) this.compileExpression(argument);
    else this.emit({ op: "push-undefined" });
    this.emit({ op: "yield" });
  }

  compileConditional(node: Node): void {
    const testNode = asNode(field(node, "test"))!;
    // 字面量条件在构建期直接落到被选中的分支，省去基本块与结果临时槽往返。
    const literal = primitiveLiteral(testNode);
    if (literal.known) {
      this.compileExpression(
        asNode(
          field(
            node,
            isTruthyConstant(literal.value) ? "consequent" : "alternate",
          ),
        )!,
      );
      return;
    }
    this.compileExpression(testNode);
    const thenBlock = this.newBlock();
    const elseBlock = this.newBlock();
    const endBlock = this.newBlock();
    const tmp = this.newTemp();
    this.terminate({ op: "branch", then: thenBlock.id, else: elseBlock.id });

    this.start(thenBlock.id);
    this.compileExpression(asNode(field(node, "consequent"))!);
    this.emit({ op: "store-local", binding: tmp });
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(elseBlock.id);
    this.compileExpression(asNode(field(node, "alternate"))!);
    this.emit({ op: "store-local", binding: tmp });
    this.terminate({ op: "jump", target: endBlock.id });

    this.start(endBlock.id);
    this.emit({ op: "load-local", binding: tmp });
  }
}
