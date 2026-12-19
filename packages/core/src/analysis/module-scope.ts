/**
 * 模块级作用域树分析。
 *
 * 与 VM 编译器内部针对单个函数的 `analysis/scope` 不同，这里面向宿主模块源码：
 * 构建模块 / 函数 / 块 / catch / 循环 / switch / 类等作用域节点，登记每个绑定
 * 的声明种类与位置，并把每个标识符引用解析到最近一层绑定。源码改写（如混淆
 * 重命名、宿主桥接分析）直接消费这棵树，不再各自维护一份作用域遍历。
 *
 * 这是纯分析：不改写源码、不做语义合法化。调用方传入已解析的 Program AST。
 */

import { childNodes } from "../frontend/ast/visitor.js";
import {
  asNode,
  field,
  type Node,
  type ProgramNode,
} from "../frontend/parser/ast-types.js";

export type ScopeKind =
  | "module"
  | "function"
  | "block"
  | "catch"
  | "for"
  | "switch"
  | "class"
  | "static-block";

export type VariableDeclarationKind =
  "var" | "let" | "const" | "using" | "await using";

export type BindingKind =
  VariableDeclarationKind | "function" | "class" | "import" | "param" | "catch";

/** 变量声明绑定的位置与上下文，供依赖“可直接重命名”判定的改写器使用。 */
export interface VariableBindingInfo {
  readonly declarationKind: VariableDeclarationKind;
  readonly declaration: Node;
  readonly declarator: Node;
  /** 绑定目标是否为单个标识符（非解构模式）。 */
  readonly simple: boolean;
  /** 是否位于模块顶层直接声明或 `export` 声明中。 */
  readonly topLevel: boolean;
  readonly exported: boolean;
  readonly exportStatement?: Node;
}

/** 具名导入说明符：本地名与导入名分开，重命名本地名时要保留导入契约。 */
export interface ImportBindingInfo {
  readonly specifier: Node;
  readonly imported: Node;
  /** 源码里是否是不带 `as` 的简写形式。 */
  readonly shorthand: boolean;
}

export interface BindingDeclaration {
  /** 绑定名的标识符节点（改名时直接替换它）。 */
  readonly node: Node;
  readonly kind: BindingKind;
  readonly variable?: VariableBindingInfo;
  readonly importInfo?: ImportBindingInfo;
  /** 函数/类声明的完整节点：node 只是名字标识符，改名后靠它恢复 `.name`。 */
  readonly declarationNode?: Node;
  /** 声明自带 `export` 前缀（export function/class）：改名需重建导出契约。 */
  readonly hasExportPrefix?: boolean;
}

export interface ExportSpecifierInfo {
  readonly specifier: Node;
  readonly exported: Node;
  readonly shorthand: boolean;
}

export interface ScopeReference {
  readonly node: Node;
  readonly name: string;
  /** 出现该引用时所在的作用域。 */
  readonly scope: ScopeNode;
  /** 解析到的最近绑定；真正未解析的全局引用为 null。 */
  binding: Binding | null;
  /** 对象字面量 / 解构赋值简写属性里的原属性键。 */
  readonly shorthandKey?: string;
  /** `export { local as exported }` 里的本地引用信息。 */
  readonly exportSpecifier?: ExportSpecifierInfo;
}

export interface Binding {
  readonly name: string;
  readonly scope: ScopeNode;
  readonly declarations: BindingDeclaration[];
  readonly references: ScopeReference[];
}

export interface ScopeNode {
  readonly kind: ScopeKind;
  readonly parent: ScopeNode | null;
  readonly children: ScopeNode[];
  readonly bindings: Map<string, Binding>;
  /** 直接发生在该作用域内、尚未按名字解析的引用记录。 */
  readonly references: ScopeReference[];
}

export interface ExportVariableStatement {
  readonly statement: Node;
  readonly declaration: Node;
}

export interface ModuleScopeAnalysis {
  readonly root: ScopeNode;
  readonly scopes: readonly ScopeNode[];
  readonly exportVariableStatements: readonly ExportVariableStatement[];
  /** 从给定作用域向上查找最近的绑定。 */
  resolve(scope: ScopeNode, name: string): Binding | null;
}

interface VariableContext {
  readonly exported: boolean;
  readonly exportStatement?: Node;
}

/**
 * 分析模块 AST 的作用域树。
 *
 * 引用解析在完整遍历之后统一进行，因此声明写在引用之后（`var` 提升、
 * 函数声明提升、块级绑定）也能正确解析到所属绑定。
 */
export function analyzeModuleScope(ast: ProgramNode): ModuleScopeAnalysis {
  const scopes: ScopeNode[] = [];
  const exportVariableStatements: ExportVariableStatement[] = [];
  const pending: ScopeReference[] = [];

  const root: ScopeNode = {
    kind: "module",
    parent: null,
    children: [],
    bindings: new Map(),
    references: [],
  };
  scopes.push(root);

  const newScope = (kind: ScopeKind, parent: ScopeNode): ScopeNode => {
    const scope: ScopeNode = {
      kind,
      parent,
      children: [],
      bindings: new Map(),
      references: [],
    };
    parent.children.push(scope);
    scopes.push(scope);
    return scope;
  };

  const nearestFunctionScope = (scope: ScopeNode): ScopeNode => {
    let current = scope;
    while (
      current.kind !== "module" &&
      current.kind !== "function" &&
      current.kind !== "static-block" &&
      current.parent !== null
    ) {
      current = current.parent;
    }
    return current;
  };

  const declare = (
    scope: ScopeNode,
    kind: BindingKind,
    node: Node,
    extras?: Pick<
      BindingDeclaration,
      "variable" | "importInfo" | "declarationNode" | "hasExportPrefix"
    >,
  ): void => {
    const name = field(node, "name");
    if (typeof name !== "string") return;
    let binding = scope.bindings.get(name);
    if (!binding) {
      binding = { name, scope, declarations: [], references: [] };
      scope.bindings.set(name, binding);
    }
    binding.declarations.push({ node, kind, ...extras });
  };

  const addReference = (
    scope: ScopeNode,
    node: Node,
    extra?: Pick<ScopeReference, "shorthandKey" | "exportSpecifier">,
  ): void => {
    const name = field(node, "name");
    if (typeof name !== "string") return;
    const ref: ScopeReference = {
      node,
      name,
      scope,
      binding: null,
      ...extra,
    };
    scope.references.push(ref);
    pending.push(ref);
  };

  const variableInfo = (
    declarationKind: VariableDeclarationKind,
    declaration: Node,
    declarator: Node,
    simple: boolean,
    topLevel: boolean,
    context: VariableContext,
  ): VariableBindingInfo => ({
    declarationKind,
    declaration,
    declarator,
    simple,
    topLevel,
    exported: context.exported,
    ...(context.exportStatement
      ? { exportStatement: context.exportStatement }
      : {}),
  });

  const visitPatternDeclaration = (
    node: Node,
    targetScope: ScopeNode,
    kind: BindingKind,
    exprScope: ScopeNode,
    extras?: Pick<BindingDeclaration, "variable" | "importInfo">,
  ): void => {
    switch (node.type) {
      case "Identifier": {
        declare(targetScope, kind, node, extras);
        return;
      }
      case "ObjectPattern": {
        const properties = field(node, "properties");
        if (!Array.isArray(properties)) return;
        for (const item of properties) {
          const prop = asNode(item);
          if (!prop) continue;
          if (prop.type === "RestElement") {
            const arg = asNode(field(prop, "argument"));
            if (arg) {
              visitPatternDeclaration(
                arg,
                targetScope,
                kind,
                exprScope,
                extras,
              );
            }
            continue;
          }
          if (field(prop, "computed") === true) {
            const key = asNode(field(prop, "key"));
            if (key) visit(key, exprScope);
          }
          const value = asNode(field(prop, "value"));
          if (value) {
            visitPatternDeclaration(
              value,
              targetScope,
              kind,
              exprScope,
              extras,
            );
          }
        }
        return;
      }
      case "ArrayPattern": {
        const elements = field(node, "elements");
        if (!Array.isArray(elements)) return;
        for (const item of elements) {
          const el = asNode(item);
          if (el) {
            visitPatternDeclaration(el, targetScope, kind, exprScope, extras);
          }
        }
        return;
      }
      case "AssignmentPattern": {
        const left = asNode(field(node, "left"));
        const right = asNode(field(node, "right"));
        if (left) {
          visitPatternDeclaration(left, targetScope, kind, exprScope, extras);
        }
        if (right) visit(right, exprScope);
        return;
      }
      case "RestElement": {
        const arg = asNode(field(node, "argument"));
        if (arg) {
          visitPatternDeclaration(arg, targetScope, kind, exprScope, extras);
        }
        return;
      }
      default:
        return;
    }
  };

  const visitVariableDeclaration = (
    node: Node,
    scope: ScopeNode,
    topLevel: boolean,
    context: VariableContext,
  ): void => {
    const kindValue = field(node, "kind");
    // `using` / `await using` 是独立声明种类（块级词法作用域），不能静默归为 const。
    const kind: VariableDeclarationKind =
      kindValue === "var" ||
      kindValue === "let" ||
      kindValue === "const" ||
      kindValue === "using" ||
      kindValue === "await using"
        ? kindValue
        : "const";
    const declarations = field(node, "declarations");
    if (!Array.isArray(declarations)) return;
    const target = kind === "var" ? nearestFunctionScope(scope) : scope;
    for (const item of declarations) {
      const decl = asNode(item);
      if (!decl) continue;
      const id = asNode(field(decl, "id"));
      if (id) {
        const info = variableInfo(
          kind,
          node,
          decl,
          id.type === "Identifier",
          topLevel && target === root,
          context,
        );
        visitPatternDeclaration(id, target, kind, scope, { variable: info });
      }
      const init = asNode(field(decl, "init"));
      if (init) visit(init, scope);
    }
  };

  const visitFunction = (node: Node, outerScope: ScopeNode): void => {
    const fnScope = newScope("function", outerScope);
    if (node.type === "FunctionExpression") {
      const id = asNode(field(node, "id"));
      if (id?.type === "Identifier") declare(fnScope, "function", id);
    }
    const params = field(node, "params");
    if (Array.isArray(params)) {
      for (const item of params) {
        const param = asNode(item);
        if (param) {
          visitPatternDeclaration(param, fnScope, "param", fnScope);
        }
      }
    }
    const body = asNode(field(node, "body"));
    if (!body) return;
    if (body.type === "BlockStatement") {
      const statements = field(body, "body");
      if (Array.isArray(statements)) {
        for (const stmt of statements) {
          const child = asNode(stmt);
          if (child) visit(child, fnScope);
        }
      }
    } else {
      visit(body, fnScope);
    }
  };

  const visitBlock = (
    node: Node,
    scope: ScopeNode,
    kind: ScopeKind,
  ): ScopeNode => {
    const blockScope = newScope(kind, scope);
    const body = field(node, "body");
    if (Array.isArray(body)) {
      for (const stmt of body) {
        const child = asNode(stmt);
        if (child) visit(child, blockScope);
      }
    }
    return blockScope;
  };

  const visitAssignmentPattern = (node: Node, scope: ScopeNode): void => {
    switch (node.type) {
      case "Identifier":
        addReference(scope, node);
        return;
      case "ObjectPattern": {
        const properties = field(node, "properties");
        if (!Array.isArray(properties)) return;
        for (const item of properties) {
          const prop = asNode(item);
          if (!prop) continue;
          if (prop.type === "RestElement") {
            const arg = asNode(field(prop, "argument"));
            if (arg) visitAssignmentPattern(arg, scope);
            continue;
          }
          if (field(prop, "computed") === true) {
            const key = asNode(field(prop, "key"));
            if (key) visit(key, scope);
          }
          const value = asNode(field(prop, "value"));
          if (!value) continue;
          if (field(prop, "shorthand") === true) {
            // 简写属性（含带默认值的 `{ x = 1 }`）的属性键就是目标标识符，
            // 必须记下原属性键，改写时保留键名、只替换目标名。
            const target =
              value.type === "AssignmentPattern"
                ? asNode(field(value, "left"))
                : value;
            if (target?.type === "Identifier") {
              addReference(scope, target, {
                shorthandKey: String(field(target, "name")),
              });
              if (value.type === "AssignmentPattern") {
                const right = asNode(field(value, "right"));
                if (right) visit(right, scope);
              }
              continue;
            }
          }
          visitAssignmentPattern(value, scope);
        }
        return;
      }
      case "ArrayPattern": {
        const elements = field(node, "elements");
        if (!Array.isArray(elements)) return;
        for (const item of elements) {
          const el = asNode(item);
          if (el) visitAssignmentPattern(el, scope);
        }
        return;
      }
      case "AssignmentPattern": {
        const left = asNode(field(node, "left"));
        const right = asNode(field(node, "right"));
        if (left) visitAssignmentPattern(left, scope);
        if (right) visit(right, scope);
        return;
      }
      case "RestElement": {
        const arg = asNode(field(node, "argument"));
        if (arg) visitAssignmentPattern(arg, scope);
        return;
      }
      default:
        visit(node, scope);
        return;
    }
  };

  const visit = (node: Node, scope: ScopeNode): void => {
    switch (node.type) {
      case "Program": {
        const body = field(node, "body");
        if (!Array.isArray(body)) return;
        for (const stmt of body) {
          const child = asNode(stmt);
          if (!child) continue;
          if (child.type === "VariableDeclaration") {
            visitVariableDeclaration(child, scope, true, { exported: false });
          } else {
            visit(child, scope);
          }
        }
        return;
      }
      case "ImportDeclaration": {
        const specifiers = field(node, "specifiers");
        if (!Array.isArray(specifiers)) return;
        for (const item of specifiers) {
          const spec = asNode(item);
          if (!spec) continue;
          const local = asNode(field(spec, "local"));
          if (local?.type !== "Identifier") continue;
          if (spec.type === "ImportSpecifier") {
            const imported = asNode(field(spec, "imported"));
            if (!imported) continue;
            declare(scope, "import", local, {
              importInfo: {
                specifier: spec,
                imported,
                shorthand:
                  local.start === imported.start && local.end === imported.end,
              },
            });
          } else {
            declare(scope, "import", local);
          }
        }
        return;
      }
      case "ExportAllDeclaration":
        return;
      case "ExportNamedDeclaration": {
        const declaration = asNode(field(node, "declaration"));
        if (declaration) {
          if (declaration.type === "VariableDeclaration") {
            exportVariableStatements.push({ statement: node, declaration });
            visitVariableDeclaration(declaration, scope, true, {
              exported: true,
              exportStatement: node,
            });
          } else {
            visit(declaration, scope);
            // `export function/class` 的名字绑定已被 declare 收录；标记它带导出
            // 前缀，改名器据此跳过（避免把对外导出名一并改掉）。
            if (declaration.type === "FunctionDeclaration") {
              const id = asNode(field(declaration, "id"));
              const name = id ? field(id, "name") : undefined;
              if (typeof name === "string") {
                const binding = scope.bindings.get(name);
                const decl = binding?.declarations.at(-1);
                if (decl) Object.assign(decl, { hasExportPrefix: true });
              }
            }
          }
          return;
        }
        if (field(node, "source") !== null) return;
        const specifiers = field(node, "specifiers");
        if (!Array.isArray(specifiers)) return;
        for (const item of specifiers) {
          const spec = asNode(item);
          if (!spec) continue;
          const local = asNode(field(spec, "local"));
          const exported = asNode(field(spec, "exported"));
          if (!local || !exported || local.type !== "Identifier") continue;
          addReference(scope, local, {
            exportSpecifier: {
              specifier: spec,
              exported,
              shorthand:
                local.start === exported.start && local.end === exported.end,
            },
          });
        }
        return;
      }
      case "ExportDefaultDeclaration": {
        const declaration = asNode(field(node, "declaration"));
        if (declaration) visit(declaration, scope);
        return;
      }
      case "VariableDeclaration": {
        visitVariableDeclaration(node, scope, false, { exported: false });
        return;
      }
      case "FunctionDeclaration": {
        const id = asNode(field(node, "id"));
        if (id?.type === "Identifier")
          declare(scope, "function", id, { declarationNode: node });
        visitFunction(node, scope);
        return;
      }
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        visitFunction(node, scope);
        return;
      }
      case "ClassDeclaration": {
        const id = asNode(field(node, "id"));
        if (id?.type === "Identifier") declare(scope, "class", id);
        const classScope = newScope("class", scope);
        // 类声明体内（superClass、计算键、方法、字段、静态块）访问类名时，
        // 命中的是类自己的不可变内部绑定，而不是外层可变绑定。
        if (id?.type === "Identifier") declare(classScope, "class", id);
        const superClass = asNode(field(node, "superClass"));
        if (superClass) visit(superClass, classScope);
        const body = asNode(field(node, "body"));
        if (body) visit(body, classScope);
        return;
      }
      case "ClassExpression": {
        const classScope = newScope("class", scope);
        const id = asNode(field(node, "id"));
        if (id?.type === "Identifier") declare(classScope, "class", id);
        const superClass = asNode(field(node, "superClass"));
        if (superClass) visit(superClass, classScope);
        const body = asNode(field(node, "body"));
        if (body) visit(body, classScope);
        return;
      }
      case "ClassBody": {
        for (const child of childNodes(node)) visit(child, scope);
        return;
      }
      case "BlockStatement": {
        visitBlock(node, scope, "block");
        return;
      }
      case "StaticBlock": {
        visitBlock(node, scope, "static-block");
        return;
      }
      case "CatchClause": {
        const catchScope = newScope("catch", scope);
        const param = asNode(field(node, "param"));
        if (param) {
          visitPatternDeclaration(param, catchScope, "catch", catchScope);
        }
        const body = asNode(field(node, "body"));
        if (!body) return;
        if (body.type === "BlockStatement") {
          const statements = field(body, "body");
          if (Array.isArray(statements)) {
            for (const stmt of statements) {
              const child = asNode(stmt);
              if (child) visit(child, catchScope);
            }
          }
        } else {
          visit(body, catchScope);
        }
        return;
      }
      case "ForStatement": {
        const init = asNode(field(node, "init"));
        const needsLoopScope =
          init?.type === "VariableDeclaration" && field(init, "kind") !== "var";
        const loopScope = needsLoopScope ? newScope("for", scope) : scope;
        if (init) visit(init, loopScope);
        const test = asNode(field(node, "test"));
        if (test) visit(test, loopScope);
        const update = asNode(field(node, "update"));
        if (update) visit(update, loopScope);
        const body = asNode(field(node, "body"));
        if (body) visit(body, loopScope);
        return;
      }
      case "ForInStatement":
      case "ForOfStatement": {
        const left = asNode(field(node, "left"));
        const needsLoopScope =
          left?.type === "VariableDeclaration" && field(left, "kind") !== "var";
        const loopScope = needsLoopScope ? newScope("for", scope) : scope;
        if (left) {
          if (left.type === "VariableDeclaration") {
            visit(left, loopScope);
          } else {
            visitAssignmentPattern(left, loopScope);
          }
        }
        const right = asNode(field(node, "right"));
        // for-of / for-in 的右侧在循环词法作用域之外求值。
        if (right) visit(right, scope);
        const body = asNode(field(node, "body"));
        if (body) visit(body, loopScope);
        return;
      }
      case "SwitchStatement": {
        const discriminant = asNode(field(node, "discriminant"));
        if (discriminant) visit(discriminant, scope);
        const switchScope = newScope("switch", scope);
        const cases = field(node, "cases");
        if (!Array.isArray(cases)) return;
        for (const item of cases) {
          const c = asNode(item);
          if (!c) continue;
          const test = asNode(field(c, "test"));
          if (test) visit(test, switchScope);
          const consequent = field(c, "consequent");
          if (!Array.isArray(consequent)) continue;
          for (const stmt of consequent) {
            const child = asNode(stmt);
            if (child) visit(child, switchScope);
          }
        }
        return;
      }
      case "Property": {
        if (field(node, "computed") === true) {
          const key = asNode(field(node, "key"));
          if (key) visit(key, scope);
        }
        const value = asNode(field(node, "value"));
        if (!value) return;
        if (field(node, "shorthand") === true && value.type === "Identifier") {
          const key = asNode(field(node, "key"));
          const keyName =
            key?.type === "Identifier"
              ? String(field(key, "name"))
              : String(field(value, "name"));
          addReference(scope, value, { shorthandKey: keyName });
        } else {
          visit(value, scope);
        }
        return;
      }
      case "MemberExpression": {
        const object = asNode(field(node, "object"));
        if (object) visit(object, scope);
        if (field(node, "computed") === true) {
          const property = asNode(field(node, "property"));
          if (property) visit(property, scope);
        }
        return;
      }
      case "MethodDefinition":
      case "PropertyDefinition": {
        if (field(node, "computed") === true) {
          const key = asNode(field(node, "key"));
          if (key) visit(key, scope);
        }
        const value = asNode(field(node, "value"));
        if (value) visit(value, scope);
        return;
      }
      case "LabeledStatement": {
        const body = asNode(field(node, "body"));
        if (body) visit(body, scope);
        return;
      }
      case "BreakStatement":
      case "ContinueStatement":
      case "MetaProperty":
        return;
      case "ObjectPattern":
      case "ArrayPattern":
      case "AssignmentPattern":
      case "RestElement": {
        visitAssignmentPattern(node, scope);
        return;
      }
      case "Identifier": {
        addReference(scope, node);
        return;
      }
      default: {
        for (const child of childNodes(node)) visit(child, scope);
        return;
      }
    }
  };

  visit(ast, root);

  const resolve = (scope: ScopeNode, name: string): Binding | null => {
    let current: ScopeNode | null = scope;
    while (current) {
      const found = current.bindings.get(name);
      if (found) return found;
      current = current.parent;
    }
    return null;
  };

  for (const ref of pending) {
    ref.binding = resolve(ref.scope, ref.name);
    if (ref.binding) ref.binding.references.push(ref);
  }

  return { root, scopes, exportVariableStatements, resolve };
}
