/**
 * 表达式遍历：解析标识符引用、登记闭包捕获、处理赋值目标与可选链。
 */

import {
  asNode,
  field,
  type FunctionLikeNode,
  type Node,
} from "../../frontend/parser/ast-types.js";
import type { ClassInfo, FuncContext } from "./types.js";
import { FunctionScope } from "./functions.js";

export abstract class ExpressionScope extends FunctionScope {
  // —— 表达式遍历 ——

  override visitExpression(node: Node | undefined, ctx: FuncContext): void {
    if (!node) return;
    this.visitExpressionInner(node, ctx);
  }

  visitExpressionInner(node: Node | undefined, ctx: FuncContext): void {
    if (!node) return;

    switch (node.type) {
      case "Identifier": {
        const name = String(field(node, "name"));
        // arguments 是隐式绑定，读取与写入必须解析到同一个目标。
        if (name === "arguments") {
          this.recordRead(node, ctx, this.resolveArgumentsRef(ctx));
          return;
        }
        this.recordRead(node, ctx, this.resolve(ctx, name));
        return;
      }

      case "Literal":
        return;

      case "BinaryExpression":
      case "LogicalExpression":
        this.visitExpression(asNode(field(node, "left")), ctx);
        this.visitExpression(asNode(field(node, "right")), ctx);
        return;

      case "UnaryExpression":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "AssignmentExpression":
        this.visitAssignmentTarget(asNode(field(node, "left")), ctx);
        {
          const right = asNode(field(node, "right"));
          this.visitExpression(right, ctx);
          // 标识符直接赋值：匿名函数按 NamedEvaluation 取名（成员赋值不推断）。
          const left = asNode(field(node, "left"));
          if (field(node, "operator") === "=" && left?.type === "Identifier") {
            this.inferFunctionName(
              right,
              String(field(left, "name")),
              ctx,
              node,
            );
          }
        }
        return;

      case "UpdateExpression":
        this.visitUpdateTarget(asNode(field(node, "argument")), ctx);
        return;

      case "MemberExpression": {
        this.visitExpression(asNode(field(node, "object")), ctx);
        const propNode = asNode(field(node, "property"));
        if (field(node, "computed") === true) {
          this.visitExpression(propNode, ctx);
        } else if (propNode?.type === "PrivateIdentifier") {
          // 私有名必须在包围类中声明，否则是语法错误。
          const name = String(field(propNode, "name"));
          const info = ctx.analyzed.classInfo;
          let found = false;
          let cur: ClassInfo | undefined = info;
          while (cur) {
            if (cur.privates.some((p) => p.name === name)) {
              found = true;
              break;
            }
            cur = cur.parent;
          }
          if (!found) {
            throw new SyntaxError(
              `Private field '#${name}' must be declared in an enclosing class`,
            );
          }
        }
        return;
      }

      case "CallExpression":
        this.visitExpression(asNode(field(node, "callee")), ctx);
        this.visitArguments(field(node, "arguments"), ctx);
        return;

      case "ConditionalExpression":
        this.visitExpression(asNode(field(node, "test")), ctx);
        this.visitExpression(asNode(field(node, "consequent")), ctx);
        this.visitExpression(asNode(field(node, "alternate")), ctx);
        return;

      case "ThisExpression":
        // 词法 this：非箭头函数 @this（depth 0），箭头函数经 up-scope 取外层 @this。
        this.recordRead(node, ctx, this.resolve(ctx, "@this"));
        return;

      case "MetaProperty":
        // new.target：词法捕获（非箭头函数 @newTarget，箭头函数经 up-scope）。
        if (
          String(field(asNode(field(node, "meta"))!, "name")) === "new" &&
          String(field(asNode(field(node, "property"))!, "name")) === "target"
        ) {
          this.recordRead(node, ctx, this.resolve(ctx, "@newTarget"));
        }
        return;

      case "ImportExpression":
        // 动态 import(source[, options])：遍历参数表达式。
        this.visitExpression(asNode(field(node, "source")), ctx);
        this.visitExpression(asNode(field(node, "options")), ctx);
        return;

      case "Super":
        // `super` 本身无绑定，由 IR 构建期基于帧的 home 对象解析。
        return;

      case "ArrayExpression": {
        const elements = field(node, "elements");
        if (Array.isArray(elements)) {
          for (const element of elements) {
            this.visitExpression(asNode(element), ctx);
          }
        }
        return;
      }

      case "ObjectExpression": {
        const properties = field(node, "properties");
        if (Array.isArray(properties)) {
          for (const property of properties) {
            const prop = asNode(property);
            if (!prop) continue;
            if (prop.type === "SpreadElement") {
              this.visitExpression(asNode(field(prop, "argument")), ctx);
              continue;
            }
            if (prop.type !== "Property") {
              throw new Error("M4: unsupported object property type");
            }
            if (field(prop, "computed") === true) {
              this.visitExpression(asNode(field(prop, "key")), ctx);
            }
            const value = asNode(field(prop, "value"));
            // 对象字面量的方法简写 / 访问器拥有 home 对象（按接收者动态解析），
            // 其箭头闭包可以合法使用 super；普通函数表达式没有 home。
            if (
              value?.type === "FunctionExpression" &&
              (field(prop, "method") === true ||
                String(field(prop, "kind")) === "get" ||
                String(field(prop, "kind")) === "set")
            ) {
              this.visitObjectMethod(value as FunctionLikeNode, ctx);
            } else {
              this.visitExpression(value, ctx);
            }
            // 对象字面量属性 / 方法 / 访问器：匿名函数按属性名推断 name。
            const keyNode = asNode(field(prop, "key"));
            const computed = field(prop, "computed") === true;
            const kind = String(field(prop, "kind"));
            const propName = computed
              ? keyNode?.type === "Literal" &&
                (typeof field(keyNode, "value") === "string" ||
                  typeof field(keyNode, "value") === "number")
                ? String(field(keyNode, "value"))
                : undefined
              : keyNode && !computed
                ? keyNode.type === "Identifier"
                  ? String(field(keyNode, "name"))
                  : keyNode.type === "Literal"
                    ? String(field(keyNode, "value"))
                    : undefined
                : undefined;
            // 属性名 "__proto__" 且非计算键时是原型设置器，不推断函数名。
            if (
              propName !== undefined &&
              !(propName === "__proto__" && !computed)
            ) {
              const inferred =
                kind === "get" || kind === "set"
                  ? `${kind} ${propName}`
                  : propName;
              this.inferFunctionName(value, inferred, ctx);
            }
          }
        }
        return;
      }

      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        // 嵌套函数继承当前（类）上下文，才能访问外层类的私有名。
        const child = this.analyzeFunction(
          node as FunctionLikeNode,
          ctx,
          ctx.currentScope,
          ctx.analyzed.classInfo,
        );
        // 类 heritage（extends）中的函数处于严格模式。
        if (ctx.inClassHeritage) child.strict = true;
        ctx.analyzed.childByNode.set(node, child);
        return;
      }

      case "ClassExpression": {
        const info = this.analyzeClass(node, ctx);
        ctx.analyzed.classByNode.set(node, info);
        return;
      }

      case "SequenceExpression": {
        const expressions = field(node, "expressions");
        if (Array.isArray(expressions)) {
          for (const expr of expressions)
            this.visitExpression(asNode(expr), ctx);
        }
        return;
      }

      case "ChainExpression":
        this.visitExpression(asNode(field(node, "expression")), ctx);
        return;

      case "TemplateLiteral": {
        const expressions = field(node, "expressions");
        if (Array.isArray(expressions)) {
          for (const expr of expressions)
            this.visitExpression(asNode(expr), ctx);
        }
        return;
      }

      case "TaggedTemplateExpression": {
        this.visitExpression(asNode(field(node, "tag")), ctx);
        this.visitExpression(asNode(field(node, "quasi")), ctx);
        return;
      }

      case "YieldExpression":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "AwaitExpression":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "SpreadElement":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "NewExpression":
        this.visitExpression(asNode(field(node, "callee")), ctx);
        this.visitArguments(field(node, "arguments"), ctx);
        return;

      // 私有名作为值出现时（如 `#x in obj` 的左侧）不参与求值。
      case "PrivateIdentifier":
        return;

      default:
        throw new Error(`M4: unsupported expression type: ${node.type}`);
    }
  }

  visitAssignmentTarget(node: Node | undefined, ctx: FuncContext): void {
    if (!node) return;
    if (node.type === "Identifier") {
      const name = String(field(node, "name"));
      // arguments 走与读取相同的解析：否则 `arguments = v` 会被当成隐式全局
      // 写入，后续读取仍然拿到原来的 arguments 对象（写入被静默丢弃）。
      const ref =
        name === "arguments"
          ? this.resolveArgumentsRef(ctx)
          : this.resolve(ctx, name);
      // const 赋值是运行期 TypeError（不是早期错误），由运行时的常量单元检查抛出。
      this.markBindingMutated(ref);
      ctx.analyzed.references.set(node, ref);
    } else if (node.type === "MemberExpression") {
      // 成员目标（obj.k / obj[k]）：成员表达式不是绑定，直接注册为
      // member 模式，IR 端用 set-property 写回。
      this.visitExpression(asNode(field(node, "object")), ctx);
      const computed = field(node, "computed") === true;
      if (computed) this.visitExpression(asNode(field(node, "property")), ctx);
      ctx.analyzed.declarationPatterns.set(node, {
        kind: "member",
        object: node,
        property: asNode(field(node, "property"))!,
        computed,
      });
    } else if (
      node.type === "ObjectPattern" ||
      node.type === "ArrayPattern" ||
      node.type === "AssignmentPattern" ||
      node.type === "RestElement"
    ) {
      // 赋值目标中的标识符引用既有绑定（可能跨块作用域），不能声明新绑定，
      // 否则会遮蔽外层变量。
      const pattern = this.resolvePattern(node, ctx);
      ctx.analyzed.declarationPatterns.set(node, pattern);
    } else {
      throw new Error("M4: unsupported assignment target");
    }
  }

  visitUpdateTarget(node: Node | undefined, ctx: FuncContext): void {
    if (node && node.type === "Identifier") {
      const name = String(field(node, "name"));
      const ref = this.resolve(ctx, name);
      this.markBindingMutated(ref);
      this.recordRead(node, ctx, ref);
    } else if (node && node.type === "MemberExpression") {
      this.visitExpression(asNode(field(node, "object")), ctx);
      if (field(node, "computed") === true) {
        this.visitExpression(asNode(field(node, "property")), ctx);
      }
    } else {
      throw new Error("M4: ++/-- target is not supported");
    }
  }

  /**
   * 分析对象字面量的方法 / 访问器：除常规嵌套函数分析外，标记为「拥有 home
   * 对象」，使箭头闭包里的 super 合法（super 的基对象按接收者原型
   * 动态解析，运行期由动态 home 提供）。
   */
  visitObjectMethod(fn: FunctionLikeNode, ctx: FuncContext): void {
    const child = this.analyzeFunction(
      fn,
      ctx,
      ctx.currentScope,
      ctx.analyzed.classInfo,
      false,
      false,
      true,
    );
    if (ctx.inClassHeritage) child.strict = true;
    ctx.analyzed.childByNode.set(fn, child);
    // children 由 analyzeFunction 集中登记（见 functions.ts）。
  }

  visitArguments(args: unknown, ctx: FuncContext): void {
    if (!Array.isArray(args)) return;
    for (const arg of args) this.visitExpression(asNode(arg), ctx);
  }
}
