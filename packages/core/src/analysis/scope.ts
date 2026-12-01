/**
 * 作用域分析器（M2 基础版）。
 *
 * 为单个普通函数构建作用域链与绑定表，并把每个标识符引用解析到 BindingId
 * （无法解析的标识符记为 null，交由 IR 层作为宿主全局读取）。M2 不支持嵌套
 * 函数 / 闭包，遇到嵌套函数声明直接报错。
 */

import type { FunctionLikeNode, Node } from "../parser/ast-types.js";
import type { Binding, BindingId, BindingKind, ScopeId } from "./binding.js";

export type ScopeKind = "function" | "block";

export interface Scope {
  readonly id: ScopeId;
  readonly kind: ScopeKind;
  readonly parentId?: ScopeId;
  readonly bindings: Map<string, BindingId>;
  readonly children: ScopeId[];
}

/** 分析结果：绑定表、参数/局部列表，以及标识符引用解析表。 */
export interface AnalyzedFunction {
  readonly params: BindingId[];
  readonly locals: BindingId[];
  readonly bindings: Map<BindingId, Binding>;
  /** Identifier 节点 → 绑定；null 表示未解析（全局）。 */
  readonly references: Map<Node, BindingId | null>;
}

/** 读取节点的任意字段（AST 节点为普通对象）。 */
function field(node: Node, key: string): unknown {
  return (node as unknown as Record<string, unknown>)[key];
}

function asNode(value: unknown): Node | undefined {
  if (typeof value === "object" && value !== null && "type" in value) {
    return value as Node;
  }
  return undefined;
}

export class ScopeAnalyzer {
  private readonly bindings = new Map<BindingId, Binding>();
  private readonly references = new Map<Node, BindingId | null>();
  private readonly scopes: Scope[] = [];
  private readonly params: BindingId[] = [];
  private readonly locals: BindingId[] = [];

  private nextBindingId = 0;
  private nextScopeId = 0;
  private nextSlot = 0;
  private functionScopeId: ScopeId | undefined;

  analyze(fn: FunctionLikeNode): AnalyzedFunction {
    const fnScope = this.createScope("function", undefined);
    this.functionScopeId = fnScope.id;

    // 形参绑定到函数作用域，槽位 0..n-1。
    const params = field(fn, "params");
    if (Array.isArray(params)) {
      for (const param of params) {
        const p = asNode(param);
        if (!p || p.type !== "Identifier") {
          throw new Error("M2 仅支持简单标识符参数");
        }
        const name = String(field(p, "name"));
        const id = this.declare(fnScope, name, "parameter");
        this.params.push(id);
        this.references.set(p, id);
      }
    }

    const body = asNode(field(fn, "body"));
    if (!body || body.type !== "BlockStatement") {
      throw new Error("M2 仅支持块体函数");
    }
    this.visitStatements(field(body, "body"), fnScope, true);

    return {
      params: this.params,
      locals: this.locals,
      bindings: this.bindings,
      references: this.references,
    };
  }

  // —— 作用域管理 ——
  private createScope(kind: ScopeKind, parentId: ScopeId | undefined): Scope {
    const scope: Scope = {
      id: this.nextScopeId++,
      kind,
      parentId,
      bindings: new Map(),
      children: [],
    };
    this.scopes.push(scope);
    if (parentId !== undefined) this.scopes[parentId]!.children.push(scope.id);
    return scope;
  }

  private declare(scope: Scope, name: string, kind: BindingKind): BindingId {
    // var 与函数声明提升到函数作用域；同名 var 复用既有绑定。
    let target = scope;
    if (kind === "var" || kind === "function") {
      target = this.scopes[this.functionScopeId!]!;
      const existing = target.bindings.get(name);
      if (existing !== undefined) return existing;
    }

    const id = this.nextBindingId++;
    const binding: Binding = {
      id,
      name,
      kind,
      scopeId: target.id,
      slot: this.nextSlot++,
      captured: false,
    };
    this.bindings.set(id, binding);
    target.bindings.set(name, id);
    if (kind !== "parameter") this.locals.push(id);
    return id;
  }

  private resolve(scope: Scope, name: string): BindingId | null {
    let current: Scope | undefined = scope;
    while (current) {
      const found = current.bindings.get(name);
      if (found !== undefined) return found;
      current =
        current.parentId !== undefined
          ? this.scopes[current.parentId]
          : undefined;
    }
    return null;
  }

  // —— 语句遍历 ——
  private visitStatements(
    statements: unknown,
    scope: Scope,
    isFunctionBody: boolean,
  ): void {
    if (!Array.isArray(statements)) return;
    for (const statement of statements) {
      const node = asNode(statement);
      if (node) this.visitStatement(node, scope, isFunctionBody);
    }
  }

  private visitStatement(
    node: Node,
    scope: Scope,
    isFunctionBody: boolean,
  ): void {
    switch (node.type) {
      case "BlockStatement":
        // 函数体块直接复用函数作用域；嵌套块新建块作用域。
        if (isFunctionBody) {
          this.visitStatements(field(node, "body"), scope, true);
        } else {
          const inner = this.createScope("block", scope.id);
          this.visitStatements(field(node, "body"), inner, false);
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
          if (!idNode || idNode.type !== "Identifier") {
            throw new Error("M2 仅支持简单标识符声明（不支持解构）");
          }
          const name = String(field(idNode, "name"));
          const bindingId = this.declare(scope, name, kind);
          this.references.set(idNode, bindingId);
          this.visitExpression(asNode(field(declarator, "init")), scope);
        }
        return;
      }

      case "FunctionDeclaration":
        throw new Error("M2 不支持嵌套函数声明（闭包留待 M4）");

      case "ReturnStatement":
        this.visitExpression(asNode(field(node, "argument")), scope);
        return;

      case "ExpressionStatement":
        this.visitExpression(asNode(field(node, "expression")), scope);
        return;

      case "IfStatement": {
        this.visitExpression(asNode(field(node, "test")), scope);
        const consequent = asNode(field(node, "consequent"));
        if (consequent) this.visitStatement(consequent, scope, false);
        const alternate = asNode(field(node, "alternate"));
        if (alternate) this.visitStatement(alternate, scope, false);
        return;
      }

      case "WhileStatement": {
        this.visitExpression(asNode(field(node, "test")), scope);
        const body = asNode(field(node, "body"));
        if (body) this.visitStatement(body, scope, false);
        return;
      }

      case "ForStatement": {
        // for 语句拥有独立块作用域（let/const 限于循环内）。
        const loopScope = this.createScope("block", scope.id);
        const init = asNode(field(node, "init"));
        if (init && init.type === "VariableDeclaration") {
          this.visitStatement(init, loopScope, false);
        } else {
          this.visitExpression(init, loopScope);
        }
        this.visitExpression(asNode(field(node, "test")), loopScope);
        this.visitExpression(asNode(field(node, "update")), loopScope);
        const body = asNode(field(node, "body"));
        if (body) this.visitStatement(body, loopScope, false);
        return;
      }

      case "EmptyStatement":
        return;

      default:
        throw new Error(`M2 不支持的语句类型: ${node.type}`);
    }
  }

  // —— 表达式遍历 ——
  private visitExpression(node: Node | undefined, scope: Scope): void {
    if (!node) return;

    switch (node.type) {
      case "Identifier": {
        const name = String(field(node, "name"));
        this.references.set(node, this.resolve(scope, name));
        return;
      }

      case "Literal":
        return;

      case "BinaryExpression":
      case "LogicalExpression":
        this.visitExpression(asNode(field(node, "left")), scope);
        this.visitExpression(asNode(field(node, "right")), scope);
        return;

      case "UnaryExpression":
        this.visitExpression(asNode(field(node, "argument")), scope);
        return;

      case "AssignmentExpression":
        this.visitAssignmentTarget(asNode(field(node, "left")), scope);
        this.visitExpression(asNode(field(node, "right")), scope);
        return;

      case "UpdateExpression":
        this.visitUpdateTarget(asNode(field(node, "argument")), scope);
        return;

      case "MemberExpression":
        this.visitExpression(asNode(field(node, "object")), scope);
        if (field(node, "computed") === true) {
          this.visitExpression(asNode(field(node, "property")), scope);
        }
        return;

      case "CallExpression":
        this.visitExpression(asNode(field(node, "callee")), scope);
        this.visitArguments(field(node, "arguments"), scope);
        return;

      case "ConditionalExpression":
        this.visitExpression(asNode(field(node, "test")), scope);
        this.visitExpression(asNode(field(node, "consequent")), scope);
        this.visitExpression(asNode(field(node, "alternate")), scope);
        return;

      case "ThisExpression":
        // this 不是绑定，交由 IR 层用 LOAD_THIS 读取帧的 thisValue。
        return;

      case "ArrayExpression": {
        const elements = field(node, "elements");
        if (Array.isArray(elements)) {
          for (const element of elements) {
            this.visitExpression(asNode(element), scope);
          }
        }
        return;
      }

      case "ObjectExpression": {
        const properties = field(node, "properties");
        if (Array.isArray(properties)) {
          for (const property of properties) {
            const prop = asNode(property);
            if (!prop || prop.type !== "Property") {
              throw new Error("M4 暂不支持的对象属性类型");
            }
            if (String(field(prop, "kind")) !== "init") {
              throw new Error("M4 暂不支持 getter / setter");
            }
            if (field(prop, "computed") === true) {
              this.visitExpression(asNode(field(prop, "key")), scope);
            }
            this.visitExpression(asNode(field(prop, "value")), scope);
          }
        }
        return;
      }

      default:
        throw new Error(`M2 不支持的表达式类型: ${node.type}`);
    }
  }

  private visitAssignmentTarget(node: Node | undefined, scope: Scope): void {
    if (!node) return;
    if (node.type === "Identifier") {
      const name = String(field(node, "name"));
      this.references.set(node, this.resolve(scope, name));
    } else if (node.type === "MemberExpression") {
      this.visitExpression(asNode(field(node, "object")), scope);
      if (field(node, "computed") === true) {
        this.visitExpression(asNode(field(node, "property")), scope);
      }
    } else {
      throw new Error("M2 不支持的赋值目标");
    }
  }

  private visitUpdateTarget(node: Node | undefined, scope: Scope): void {
    if (node && node.type === "Identifier") {
      const name = String(field(node, "name"));
      this.references.set(node, this.resolve(scope, name));
    } else {
      throw new Error("M2 的 ++/-- 仅支持标识符");
    }
  }

  private visitArguments(args: unknown, scope: Scope): void {
    if (!Array.isArray(args)) return;
    for (const arg of args) this.visitExpression(asNode(arg), scope);
  }
}
