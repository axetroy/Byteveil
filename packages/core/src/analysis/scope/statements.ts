/**
 * 语句遍历：块入口的提升与预声明、声明语句、控制流与异常处理。
 */

import {
  asNode,
  field,
  type FunctionLikeNode,
  type Node,
} from "../../frontend/parser/ast-types.js";
import type { BindingId, BindingKind } from "../binding.js";
import type { FuncContext } from "./types.js";
import { ExpressionScope } from "./expressions.js";
import { isStaticConstructorExpression } from "./helpers.js";

export abstract class StatementScope extends ExpressionScope {
  // —— 语句遍历 ——
  /** 预声明函数声明（提升）：块入口声明其名绑定，供声明前引用。 */
  hoistFunctions(statements: unknown[], ctx: FuncContext): void {
    for (const statement of statements) {
      const node = asNode(statement);
      if (!node || node.type !== "FunctionDeclaration") continue;
      const idNode = asNode(field(node, "id"));
      if (!idNode || this.predeclared.has(idNode)) continue;
      this.predeclared.add(idNode);
      const name = String(field(idNode, "name"));
      // 重复函数声明在非严格模式下允许，复用现有绑定（避免与 let/const 早错检查冲突）。
      const existing = ctx.currentScope.bindings.get(name);
      if (existing !== undefined) {
        ctx.analyzed.references.set(idNode, { binding: existing, depth: 0 });
        continue;
      }
      // 函数体顶层的函数声明进入变量环境（全局代码模式下即全局属性）；
      // 块级函数声明仍为块作用域的 let 绑定。
      const kind = ctx.currentScope === ctx.functionScope ? "function" : "let";
      const binding = this.declare(ctx, ctx.currentScope, name, kind);
      ctx.analyzed.references.set(idNode, { binding, depth: 0 });
    }
  }

  /**
   * 记录变量声明初始化对“初值恒为构造器”证明的影响。
   *
   * 只有 let / const 词法绑定能仅凭初始化表达式证明：它们在声明处一次性
   * 初始化，TDZ 保证此前读取必然抛错，不会观察到未初始化值。`var` 初始化
   * 晚于函数声明提升且会复用同名形参 / 函数绑定，不纳入证明；写入这类
   * 绑定时只保守标记为已改写。
   */
  private recordVariableInit(
    bindingId: BindingId,
    kind: BindingKind,
    init: Node | undefined,
  ): void {
    const binding = this.bindings.get(bindingId);
    if (!binding) return;
    if (kind === "let" || kind === "const") {
      binding.constructorInit =
        init !== undefined && isStaticConstructorExpression(init);
      return;
    }
    if (kind === "var" && init !== undefined && binding.kind !== "var") {
      binding.mutated = true;
    }
  }

  override visitStatements(
    statements: unknown,
    ctx: FuncContext,
    isFunctionBody: boolean,
  ): void {
    if (!Array.isArray(statements)) return;
    // 先预声明函数声明（提升），使声明前可调用；也让 let/const 模式默认值中的
    // 函数名引用能解析到绑定，而不是退化成全局查找。
    this.hoistFunctions(statements, ctx);
    // 块入口预声明 let/const，使提前引用解析到绑定（TDZ 由运行期 initialized 标志保证）。
    this.hoistLexical(statements, ctx);
    for (const statement of statements) {
      const node = asNode(statement);
      if (node) this.visitStatement(node, ctx, isFunctionBody);
    }
  }

  /** 预声明块内 let/const 绑定（不初始化，运行期保持 TDZ）。 */
  hoistLexical(statements: unknown[], ctx: FuncContext): void {
    for (const statement of statements) {
      const node = asNode(statement);
      if (!node) continue;
      // 类声明同样有 TDZ：块入口预声明类名（不初始化），提前访问抛 ReferenceError。
      if (node.type === "ClassDeclaration") {
        const idNode = asNode(field(node, "id"));
        if (idNode && !this.predeclared.has(idNode)) {
          this.predeclared.add(idNode);
          const binding = this.declare(
            ctx,
            ctx.currentScope,
            String(field(idNode, "name")),
            "let",
          );
          // 登记引用：类声明语句处按此复用绑定，避免重复声明。
          ctx.analyzed.references.set(idNode, { binding, depth: 0 });
          this.recordGlobalLexical(ctx, String(field(idNode, "name")), binding);
        }
        continue;
      }
      // for / for-in / for-of 头部的 var 也提升到函数作用域；否则循环前的
      // 同名引用会被当成未声明标识符（globalCode=false 时直接抛 ReferenceError）。
      if (
        node.type === "ForStatement" ||
        node.type === "ForInStatement" ||
        node.type === "ForOfStatement"
      ) {
        const head = asNode(
          field(node, node.type === "ForStatement" ? "init" : "left"),
        );
        if (
          head?.type === "VariableDeclaration" &&
          String(field(head, "kind")) === "var"
        ) {
          const declarations = field(head, "declarations");
          for (const declaration of Array.isArray(declarations)
            ? declarations
            : []) {
            const declarator = asNode(declaration);
            const idNode = declarator && asNode(field(declarator, "id"));
            if (!idNode || this.predeclared.has(idNode)) continue;
            this.predeclared.add(idNode);
            const pattern = this.declarePattern(
              idNode,
              ctx,
              ctx.functionScope,
              "var",
            );
            if (idNode.type !== "Identifier") {
              ctx.analyzed.declarationPatterns.set(idNode, pattern);
            }
          }
        }
        continue;
      }
      if (node.type !== "VariableDeclaration") continue;
      const kind = String(field(node, "kind"));
      // var 提升到函数作用域（declare 内部处理），块入口预声明以支持提升读取。
      if (kind !== "let" && kind !== "const" && kind !== "var") continue;
      const declarations = field(node, "declarations");
      for (const declaration of Array.isArray(declarations)
        ? declarations
        : []) {
        const declarator = asNode(declaration);
        if (!declarator) continue;
        const idNode = asNode(field(declarator, "id"));
        if (!idNode || this.predeclared.has(idNode)) continue;
        this.predeclared.add(idNode);
        const pattern = this.declarePattern(
          idNode,
          ctx,
          ctx.currentScope,
          kind as BindingKind,
        );
        if (idNode.type !== "Identifier") {
          ctx.analyzed.declarationPatterns.set(idNode, pattern);
        }
        if (kind === "let" || kind === "const") {
          this.collectGlobalLexicals(ctx, pattern);
        }
      }
    }
  }

  /**
   * 登记全局代码顶层的词法绑定。
   *
   * 只有「函数体最外层、且该函数按脚本体编译」的 let / const / class 才属于
   * realm 的全局词法环境；块内的词法绑定仍留在块作用域里。
   */
  override recordGlobalLexical(
    ctx: FuncContext,
    name: string,
    binding: BindingId,
  ): void {
    if (ctx.analyzed.globalCode !== true) return;
    if (ctx.currentScope !== ctx.functionScope) return;
    if (!ctx.analyzed.globalLexicals) ctx.analyzed.globalLexicals = [];
    ctx.analyzed.globalLexicals.push({ name, binding });
  }

  visitStatement(node: Node, ctx: FuncContext, isFunctionBody: boolean): void {
    switch (node.type) {
      case "BlockStatement":
        if (isFunctionBody) {
          this.visitStatements(field(node, "body"), ctx, true);
        } else {
          const inner = this.createScope("block", ctx.currentScope.id, ctx.id);
          const prev = ctx.currentScope;
          ctx.currentScope = inner;
          this.visitStatements(field(node, "body"), ctx, false);
          ctx.currentScope = prev;
        }
        return;

      case "VariableDeclaration": {
        const kind = String(field(node, "kind")) as BindingKind;
        const declarations = field(node, "declarations");
        if (!Array.isArray(declarations)) return;
        for (const declaration of declarations) {
          const declarator = asNode(declaration);
          if (!declarator) continue;
          const idNode = asNode(field(declarator, "id"));
          if (!idNode) continue;
          const initNode = asNode(field(declarator, "init"));
          // 已在块入口预声明：跳过重复声明，仅访问初始化表达式。
          if (this.predeclared.has(idNode)) {
            this.visitExpression(initNode, ctx);
            if (idNode.type === "Identifier") {
              const ref = ctx.analyzed.references.get(idNode);
              if (ref) this.recordVariableInit(ref.binding, kind, initNode);
              this.inferFunctionName(
                initNode,
                String(field(idNode, "name")),
                ctx,
              );
            }
            continue;
          }
          if (idNode.type !== "Identifier") {
            const pattern = this.declarePattern(
              idNode,
              ctx,
              ctx.currentScope,
              kind,
            );
            ctx.analyzed.declarationPatterns.set(idNode, pattern);
          } else {
            const name = String(field(idNode, "name"));
            const bid = this.declare(ctx, ctx.currentScope, name, kind);
            ctx.analyzed.references.set(idNode, { binding: bid, depth: 0 });
            this.recordVariableInit(bid, kind, initNode);
          }
          this.visitExpression(initNode, ctx);
          if (idNode.type === "Identifier") {
            this.inferFunctionName(
              initNode,
              String(field(idNode, "name")),
              ctx,
            );
          }
        }
        return;
      }

      case "FunctionDeclaration": {
        const idNode = asNode(field(node, "id"));
        const name = idNode ? String(field(idNode, "name")) : "<anonymous>";
        // 已预声明的函数绑定须复用（否则闭包存入新绑定、调用读到未初始化的旧绑定）：
        // 绑定可能位于当前块，也可能已被提升到变量环境。
        const hoisted = idNode
          ? ctx.analyzed.references.get(idNode)
          : undefined;
        const bid = hoisted
          ? hoisted.binding
          : this.declare(ctx, ctx.currentScope, name, "function");
        if (idNode) {
          ctx.analyzed.references.set(idNode, { binding: bid, depth: 0 });
        }
        // 函数作用域的普通函数声明在函数入口就初始化为函数对象；只有
        // 非 async / generator 的普通函数才是构造器。块级函数声明（let 绑定）
        // 涉及 Annex B 语义，不纳入证明。
        const fnBinding = this.bindings.get(bid);
        if (fnBinding && fnBinding.kind === "function") {
          fnBinding.constructorInit =
            field(node, "async") !== true && field(node, "generator") !== true;
        }
        const child = this.analyzeFunction(
          node as FunctionLikeNode,
          ctx,
          ctx.currentScope,
        );
        ctx.analyzed.childByNode.set(node, child);
        return;
      }

      case "ClassDeclaration": {
        const idNode = asNode(field(node, "id"));
        const name = idNode ? String(field(idNode, "name")) : "<anonymous>";
        // 已在块入口预声明（TDZ）则复用现有绑定，否则就地声明。
        const hoisted = idNode
          ? ctx.analyzed.references.get(idNode)
          : undefined;
        const bid = hoisted
          ? hoisted.binding
          : this.declare(ctx, ctx.currentScope, name, "let");
        if (idNode) {
          ctx.analyzed.references.set(idNode, { binding: bid, depth: 0 });
        }
        // 类声明求值成功后绑定必然持有类构造器；后续改写由 mutated 标记。
        const classBinding = this.bindings.get(bid);
        if (classBinding) classBinding.constructorInit = true;
        const info = this.analyzeClass(node, ctx);
        ctx.analyzed.classByNode.set(node, info);
        return;
      }

      case "ReturnStatement":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "ThrowStatement":
        this.visitExpression(asNode(field(node, "argument")), ctx);
        return;

      case "ExpressionStatement":
        this.visitExpression(asNode(field(node, "expression")), ctx);
        return;

      case "IfStatement": {
        this.visitExpression(asNode(field(node, "test")), ctx);
        const consequent = asNode(field(node, "consequent"));
        if (consequent) this.visitStatement(consequent, ctx, false);
        const alternate = asNode(field(node, "alternate"));
        if (alternate) this.visitStatement(alternate, ctx, false);
        return;
      }

      case "WhileStatement": {
        this.visitExpression(asNode(field(node, "test")), ctx);
        const body = asNode(field(node, "body"));
        if (body) this.visitStatement(body, ctx, false);
        return;
      }

      case "ForStatement": {
        const loopScope = this.createScope(
          "block",
          ctx.currentScope.id,
          ctx.id,
        );
        const prev = ctx.currentScope;
        ctx.currentScope = loopScope;
        const init = asNode(field(node, "init"));
        if (init && init.type === "VariableDeclaration") {
          this.visitStatement(init, ctx, false);
        } else {
          this.visitExpression(init, ctx);
        }
        this.visitExpression(asNode(field(node, "test")), ctx);
        this.visitExpression(asNode(field(node, "update")), ctx);
        const body = asNode(field(node, "body"));
        if (body) this.visitStatement(body, ctx, false);
        ctx.currentScope = prev;
        return;
      }

      case "TryStatement": {
        const block = asNode(field(node, "block"));
        if (block) this.visitStatement(block, ctx, false);
        const handler = asNode(field(node, "handler")); // CatchClause
        if (handler) {
          const catchScope = this.createScope(
            "block",
            ctx.currentScope.id,
            ctx.id,
          );
          const prev = ctx.currentScope;
          ctx.currentScope = catchScope;
          const param = asNode(field(handler, "param"));
          if (param) {
            if (param.type === "Identifier") {
              const name = String(field(param, "name"));
              const bid = this.declare(ctx, catchScope, name, "let");
              ctx.analyzed.references.set(param, { binding: bid, depth: 0 });
            } else {
              // catch 形参支持解构模式：声明其中的绑定并记录初始化描述，
              // 由 IR 在 catch 入口用异常值执行模式初始化。
              const pattern = this.declarePattern(
                param,
                ctx,
                catchScope,
                "let",
              );
              ctx.analyzed.declarationPatterns.set(param, pattern);
            }
          }
          const body = asNode(field(handler, "body"));
          if (body) this.visitStatement(body, ctx, false);
          ctx.currentScope = prev;
        }
        const finalizer = asNode(field(node, "finalizer"));
        if (finalizer) this.visitStatement(finalizer, ctx, false);
        return;
      }

      case "ForInStatement":
      case "ForOfStatement": {
        const loopScope = this.createScope(
          "block",
          ctx.currentScope.id,
          ctx.id,
        );
        const prev = ctx.currentScope;
        ctx.currentScope = loopScope;
        const left = asNode(field(node, "left"));
        if (left && left.type === "VariableDeclaration") {
          this.visitStatement(left, ctx, false);
        } else {
          this.visitAssignmentTarget(left, ctx);
        }
        this.visitExpression(asNode(field(node, "right")), ctx);
        const body = asNode(field(node, "body"));
        if (body) this.visitStatement(body, ctx, false);
        ctx.currentScope = prev;
        return;
      }

      case "DoWhileStatement":
        this.visitStatement(asNode(field(node, "body"))!, ctx, false);
        this.visitExpression(asNode(field(node, "test")), ctx);
        return;

      case "LabeledStatement":
        this.visitStatement(asNode(field(node, "body"))!, ctx, false);
        return;

      case "BreakStatement":
      case "ContinueStatement":
        return;

      case "SwitchStatement": {
        this.visitExpression(asNode(field(node, "discriminant")), ctx);
        const switchScope = this.createScope(
          "block",
          ctx.currentScope.id,
          ctx.id,
        );
        const prev = ctx.currentScope;
        ctx.currentScope = switchScope;
        const cases = field(node, "cases");
        if (Array.isArray(cases)) {
          const caseNodes = cases
            .map(asNode)
            .filter(
              (item): item is Node => !!item && item.type === "SwitchCase",
            );
          // CaseBlock 的所有 case 共享一个词法作用域，绑定在进入块时就已实例化
          // （TDZ）。因此必须在求值任何 case 选择器之前预声明全部 let/const，
          // 否则选择器里的闭包会解析到外层同名变量。
          for (const caseNode of caseNodes) {
            const consequent = field(caseNode, "consequent");
            if (Array.isArray(consequent)) {
              this.hoistFunctions(consequent, ctx);
              this.hoistLexical(consequent, ctx);
            }
          }
          for (const caseNode of caseNodes) {
            this.visitExpression(asNode(field(caseNode, "test")), ctx);
            this.visitStatements(field(caseNode, "consequent"), ctx, false);
          }
        }
        ctx.currentScope = prev;
        return;
      }

      case "DebuggerStatement":
        return;

      case "EmptyStatement":
        return;

      default:
        throw new Error(`M4: unsupported statement type: ${node.type}`);
    }
  }
}
