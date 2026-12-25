/**
 * 参数模式与解构目标：默认值、rest、对象 / 数组解构的绑定声明与求值顺序。
 */

import { asNode, field, type Node } from "../../frontend/parser/ast-types.js";
import type { BindingKind } from "../binding.js";
import type { FuncContext, ParamPattern, Scope } from "./types.js";
import { ScopeBase } from "./base.js";

export abstract class PatternScope extends ScopeBase {
  /** 递归声明参数模式中的绑定，返回模式描述。 */
  declarePattern(
    node: Node,
    ctx: FuncContext,
    scope: Scope,
    kind: BindingKind = "let",
  ): ParamPattern {
    switch (node.type) {
      case "Identifier": {
        const name = String(field(node, "name"));
        const bid = this.declare(ctx, scope, name, kind);
        ctx.analyzed.references.set(node, { binding: bid, depth: 0 });
        return { kind: "identifier", binding: bid, name };
      }
      case "AssignmentPattern": {
        const left = this.declarePattern(
          asNode(field(node, "left"))!,
          ctx,
          scope,
          kind,
        );
        const def = asNode(field(node, "right"))!;
        this.visitExpression(def, ctx);
        // 默认值中的匿名函数：按 NamedEvaluation 取绑定名。
        if (left.kind === "identifier") {
          this.inferFunctionName(def, left.name ?? "", ctx);
        }
        return { kind: "default", left, defaultExpr: def };
      }
      case "RestElement": {
        const argument = asNode(field(node, "argument"))!;
        const pattern = this.declarePattern(argument, ctx, scope, kind);
        return { kind: "rest", argument: pattern };
      }
      case "MemberExpression": {
        this.visitExpression(asNode(field(node, "object")), ctx);
        const computed = field(node, "computed") === true;
        if (computed)
          this.visitExpression(asNode(field(node, "property")), ctx);
        return {
          kind: "member",
          object: node,
          property: asNode(field(node, "property"))!,
          computed,
        };
      }
      case "ObjectPattern": {
        const props = field(node, "properties");
        const properties: {
          key: Node;
          computed: boolean;
          value: ParamPattern;
        }[] = [];
        let rest: ParamPattern | undefined;
        if (Array.isArray(props)) {
          for (const prop of props) {
            const p = asNode(prop);
            if (!p) continue;
            if (p.type === "RestElement") {
              rest = this.declarePattern(
                asNode(field(p, "argument"))!,
                ctx,
                scope,
                kind,
              );
              continue;
            }
            if (p.type !== "Property") {
              throw new Error("M4: unsupported object parameter property type");
            }
            const computed = field(p, "computed") === true;
            if (computed) {
              this.visitExpression(asNode(field(p, "key")), ctx);
            }
            const value = this.declarePattern(
              asNode(field(p, "value"))!,
              ctx,
              scope,
              kind,
            );
            properties.push({ key: asNode(field(p, "key"))!, computed, value });
          }
        }
        return { kind: "object", properties, rest };
      }
      case "ArrayPattern": {
        const elems = field(node, "elements");
        const elements: (ParamPattern | null)[] = [];
        if (Array.isArray(elems)) {
          for (const el of elems) {
            const e = asNode(el);
            elements.push(e ? this.declarePattern(e, ctx, scope, kind) : null);
          }
        }
        return { kind: "array", elements };
      }
      default:
        throw new Error(`M4: unsupported parameter pattern: ${node.type}`);
    }
  }

  /**
   * 递归解析赋值目标模式（与 declarePattern 同构），标识符解析为既有绑定
   * 而非新声明——解构赋值目标 / 循环目标不引入新名字。
   */
  resolvePattern(node: Node, ctx: FuncContext): ParamPattern {
    switch (node.type) {
      case "Identifier": {
        const name = String(field(node, "name"));
        // arguments 与普通标识符一样参与解构赋值；必须解析到隐藏 @arguments，
        // 否则会被当成隐式全局写入。
        const ref =
          name === "arguments"
            ? this.resolveArgumentsRef(ctx)
            : this.resolve(ctx, name);
        if (!ref) {
          // 未绑定标识符：隐式全局赋值。登记空引用，产物层才能把它识别为
          // 未解析名并生成宿主绑定桥接。
          ctx.analyzed.references.set(node, null);
          return { kind: "global", name };
        }
        // 解构赋值写入 const 是运行时 TypeError（简单赋值才是早期错误）。
        this.markBindingMutated(ref);
        if (this.bindings.get(ref.binding)?.kind === "const") {
          return { kind: "const-write", name };
        }
        ctx.analyzed.references.set(node, {
          binding: ref.binding,
          depth: ref.depth,
        });
        return {
          kind: "identifier",
          binding: ref.binding,
          name,
          depth: ref.depth,
        };
      }
      case "AssignmentPattern": {
        const left = this.resolvePattern(asNode(field(node, "left"))!, ctx);
        const def = asNode(field(node, "right"))!;
        this.visitExpression(def, ctx);
        // 解构赋值默认值：匿名函数按 NamedEvaluation 取绑定名。
        if (left.kind === "identifier") {
          this.inferFunctionName(def, left.name ?? "", ctx);
        }
        return { kind: "default", left, defaultExpr: def };
      }
      case "RestElement": {
        const argument = this.resolvePattern(
          asNode(field(node, "argument"))!,
          ctx,
        );
        return { kind: "rest", argument };
      }
      case "MemberExpression": {
        this.visitExpression(asNode(field(node, "object")), ctx);
        const computed = field(node, "computed") === true;
        if (computed)
          this.visitExpression(asNode(field(node, "property")), ctx);
        return {
          kind: "member",
          object: node,
          property: asNode(field(node, "property"))!,
          computed,
        };
      }
      case "ObjectPattern": {
        const props = field(node, "properties");
        const properties: {
          key: Node;
          computed: boolean;
          value: ParamPattern;
        }[] = [];
        let rest: ParamPattern | undefined;
        if (Array.isArray(props)) {
          for (const prop of props) {
            const p = asNode(prop);
            if (!p) continue;
            if (p.type === "RestElement") {
              rest = this.resolvePattern(asNode(field(p, "argument"))!, ctx);
              continue;
            }
            if (p.type !== "Property") {
              throw new Error("M4: unsupported object property type");
            }
            const computed = field(p, "computed") === true;
            if (computed) {
              this.visitExpression(asNode(field(p, "key")), ctx);
            }
            const value = this.resolvePattern(asNode(field(p, "value"))!, ctx);
            properties.push({ key: asNode(field(p, "key"))!, computed, value });
          }
        }
        return { kind: "object", properties, rest };
      }
      case "ArrayPattern": {
        const elems = field(node, "elements");
        const elements: (ParamPattern | null)[] = [];
        if (Array.isArray(elems)) {
          for (const el of elems) {
            const e = asNode(el);
            elements.push(e ? this.resolvePattern(e, ctx) : null);
          }
        }
        return { kind: "array", elements };
      }
      default:
        throw new Error(`M4: unsupported assignment target: ${node.type}`);
    }
  }

  /** 解构声明模式里逐个登记词法绑定。 */
  collectGlobalLexicals(ctx: FuncContext, pattern: ParamPattern): void {
    switch (pattern.kind) {
      case "identifier":
        this.recordGlobalLexical(
          ctx,
          pattern.name ?? this.bindings.get(pattern.binding)?.name ?? "",
          pattern.binding,
        );
        return;
      case "default":
        this.collectGlobalLexicals(ctx, pattern.left);
        return;
      case "rest":
        this.collectGlobalLexicals(ctx, pattern.argument);
        return;
      case "array":
        for (const element of pattern.elements) {
          if (element) this.collectGlobalLexicals(ctx, element);
        }
        return;
      case "object":
        for (const property of pattern.properties) {
          this.collectGlobalLexicals(ctx, property.value);
        }
        if (pattern.rest) this.collectGlobalLexicals(ctx, pattern.rest);
        return;
      default:
        return;
    }
  }
}
