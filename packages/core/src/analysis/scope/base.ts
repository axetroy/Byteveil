/**
 * 作用域分析基类：作用域图、绑定声明与名字解析。
 *
 * 参数模式、类成员、函数体、表达式、语句的遍历分别在 patterns.ts、classes.ts、
 * functions.ts、expressions.ts、statements.ts 里实现，按继承链串起来。遍历是
 * 互相递归的（语句里有表达式，表达式里有函数体），所以「向上调用」的方法在
 * 类末尾声明成 abstract：实现层漏写或签名漂移会在编译期报错。
 */

import {
  type FunctionLikeNode,
  type Node,
} from "../../frontend/parser/ast-types.js";
import type { Binding, BindingId, BindingKind, ScopeId } from "../binding.js";
import type {
  AnalyzedFunction,
  ClassInfo,
  FuncContext,
  ResolvedRef,
  Scope,
  ScopeKind,
} from "./types.js";

export abstract class ScopeBase {
  protected readonly scopes: Scope[] = [];
  protected readonly bindings = new Map<BindingId, Binding>();
  protected readonly functions: AnalyzedFunction[] = [];
  /** 已在块入口预声明的 let/const 绑定节点。 */
  protected readonly predeclared = new Set<Node>();

  protected nextBindingId = 0;
  protected nextScopeId = 0;
  /** 私有成员（#x）的模块级唯一索引。 */
  protected nextPrivId = 0;
  /** 计算成员名（[k]）的全局唯一后缀，避免多个类在同一作用域中冲突。 */
  protected nextComputedKeyId = 0;

  createScope(
    kind: ScopeKind,
    parentId: ScopeId | undefined,
    functionId: number,
  ): Scope {
    const scope: Scope = {
      id: this.nextScopeId++,
      kind,
      parentId,
      functionId,
      bindings: new Map(),
      children: [],
    };
    this.scopes.push(scope);
    if (parentId !== undefined) this.scopes[parentId]!.children.push(scope.id);
    return scope;
  }

  declare(
    ctx: FuncContext,
    scope: Scope,
    name: string,
    kind: BindingKind,
  ): BindingId {
    // var / 函数声明提升到本函数的函数作用域；同名 var 复用既有绑定。
    let target = scope;
    if (kind === "var" || kind === "function") {
      target = ctx.functionScope;
      const existing = target.bindings.get(name);
      if (existing !== undefined) {
        const existingBinding = this.bindings.get(existing)!;
        // 早错：var/函数不能与已有的 let/const 同名（同一词法环境）。
        // var 与 parameter 同名在非严格模式下允许（var 被忽略/复用），不报错。
        if (
          existingBinding.kind === "let" ||
          existingBinding.kind === "const"
        ) {
          this.recordEarlyError(
            ctx,
            `Identifier '${name}' has already been declared`,
          );
        }
        return existing; // 同名 var/函数/参数复用
      }
    } else {
      // let/const/class：检查当前作用域是否已有同名绑定（重复词法声明）
      const existing = scope.bindings.get(name);
      if (existing !== undefined) {
        this.recordEarlyError(
          ctx,
          `Identifier '${name}' has already been declared`,
        );
      } else if (scope === ctx.functionScope) {
        // 仅在函数体顶层（scope === functionScope）才检查与 var/函数的同名冲突。
        // 块内的 let/const 与外层 var 不冲突（如 class 表达式的类名 vs 外层 var C）。
        const funcExisting = ctx.functionScope.bindings.get(name);
        if (funcExisting !== undefined) {
          const funcBinding = this.bindings.get(funcExisting)!;
          if (funcBinding.kind === "var" || funcBinding.kind === "function") {
            this.recordEarlyError(
              ctx,
              `Identifier '${name}' has already been declared`,
            );
          }
        }
      }
    }

    // 函数里的 `var arguments` 是重复声明隐式 arguments 绑定，不是新变量。
    if (
      kind === "var" &&
      name === "arguments" &&
      target === ctx.functionScope &&
      ctx.analyzed.argumentsBinding !== undefined
    ) {
      return ctx.analyzed.argumentsBinding;
    }

    // 全局代码模式：根函数作用域的 var / 函数声明同时是全局对象属性。
    // 块级函数声明是 let 绑定，不计入。
    const isGlobalCodeBinding =
      (kind === "var" || kind === "function") &&
      target === ctx.functionScope &&
      ctx.analyzed.globalCode === true;
    const id = this.nextBindingId++;
    const binding: Binding = {
      id,
      name,
      kind,
      scopeId: target.id,
      functionId: ctx.id,
      slot: ctx.nextSlot++,
      captured: false,
      referenced: false,
      mutated: false,
      constructorInit: false,
      ...(isGlobalCodeBinding ? { globalCode: true } : {}),
    };
    this.bindings.set(id, binding);
    target.bindings.set(name, id);
    ctx.analyzed.bindings.set(id, binding);
    if (isGlobalCodeBinding) ctx.analyzed.globalBindings.set(id, name);
    if (kind === "var") ctx.analyzed.hoistedVars.push(id);
    if (kind !== "parameter") ctx.analyzed.locals.push(id);
    return id;
  }

  /** 记录早错（仅记录第一个，后续编译继续，由运行时抛出）。 */
  recordEarlyError(ctx: FuncContext, message: string): void {
    if (!ctx.analyzed.earlyError) {
      ctx.analyzed.earlyError = new SyntaxError(message);
    }
  }

  /** 标记绑定被显式改写，使其不再能静态证明恒为构造器。 */
  protected markBindingMutated(resolved: ResolvedRef | null): void {
    if (!resolved) return;
    const binding = this.bindings.get(resolved.binding);
    if (binding) binding.mutated = true;
  }

  /** 解析名字：先本函数作用域链，再逐层父函数（depth 递增）。 */
  resolve(ctx: FuncContext, name: string): ResolvedRef | null {
    let current: FuncContext = ctx;
    let scope: Scope | undefined = ctx.currentScope;
    let depth = 0;

    for (;;) {
      while (scope) {
        const found = scope.bindings.get(name);
        if (found !== undefined) {
          if (depth > 0) this.bindings.get(found)!.captured = true;
          return { binding: found, depth };
        }
        scope =
          scope.parentId !== undefined
            ? this.scopes[scope.parentId]
            : undefined;
      }
      if (!current.parent) return null; // 全局
      // 跨越到父函数：从“当前函数在父作用域中的定义位置”继续查找。
      scope = current.definingScope;
      current = current.parent;
      depth++;
    }
  }

  /** 记录一次“读取”引用：登记到 references，并把目标绑定标记为已引用。 */
  recordRead(node: Node, ctx: FuncContext, resolved: ResolvedRef | null): void {
    ctx.analyzed.references.set(node, resolved);
    if (resolved) {
      const binding = this.bindings.get(resolved.binding);
      if (binding) binding.referenced = true;
    }
  }

  /**
   * 解析 `arguments` 标识符的绑定目标。
   *
   * 非箭头函数里 arguments 是本函数的隐式绑定：外层同名变量不能遮蔽它，
   * 因此只在「本函数拥有隐藏 @arguments 绑定且解析不到更近的绑定」时使用它。
   * 箭头函数没有自己的 arguments，优先外层真实绑定，其次捕获外层 @arguments。
   */
  resolveArgumentsRef(ctx: FuncContext): ResolvedRef | null {
    const ref = this.resolve(ctx, "arguments");
    if (
      !ctx.isArrow &&
      ctx.analyzed.argumentsBinding !== undefined &&
      (!ref || ref.depth > 0)
    ) {
      return this.resolve(ctx, "@arguments");
    }
    if (ctx.isArrow && !ref) {
      const outerArgs = this.resolve(ctx, "@arguments");
      if (outerArgs) return outerArgs;
    }
    return ref;
  }

  // —— 跨层契约：实现在继承链上层 ——

  abstract analyzeFunction(
    fn: FunctionLikeNode,
    parent: FuncContext | undefined,
    definingScope: Scope | undefined,
    classInfo?: ClassInfo,
    strictContext?: boolean,
    globalCode?: boolean,
    superContext?: boolean,
  ): AnalyzedFunction;
  abstract inferFunctionName(
    node: Node | undefined,
    name: string,
    ctx: FuncContext,
    target?: Node,
  ): void;
  abstract visitExpression(node: Node | undefined, ctx: FuncContext): void;
  abstract visitStatements(
    statements: unknown,
    ctx: FuncContext,
    isFunctionBody: boolean,
  ): void;
  abstract recordGlobalLexical(
    ctx: FuncContext,
    name: string,
    binding: BindingId,
  ): void;
}
