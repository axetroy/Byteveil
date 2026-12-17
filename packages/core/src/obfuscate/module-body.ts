/**
 * 模块体虚拟化（B 方案）的源码预处理器。
 *
 * ESM 的 `import` / `export` 只能出现在模块顶层，无法被包进函数。因此这里保留
 * 所有导入与导出声明，把其余顶层语句整体搬进一个虚拟函数。导出绑定改写为由模块
 * 顶层的 `var` 持有，虚拟函数通过既有的宿主绑定桥接读写它们；非导出声明保留在
 * 虚拟函数内部，作为 VM 局部绑定，不暴露到宿主作用域。
 *
 * 这是一次纯文本预处理：输出仍是普通 ESM 源码，由 `obfuscate()` 接管后续的
 * 包装器与运行时注入。
 */

import { ByteveilError, error } from "../diagnostics/diagnostic.js";
import { childNodes, walk } from "../frontend/ast/visitor.js";
import { AcornParserAdapter } from "../frontend/parser/acorn-adapter.js";
import {
  asNode,
  field,
  type Node,
  type ParseOptions,
} from "../frontend/parser/ast-types.js";
import {
  applyEdits,
  type SourceEdit,
} from "../backend/output/source-patcher.js";

export interface ModuleBodyRewriteOptions {
  sourceType?: ParseOptions["sourceType"];
  ecmaVersion?: ParseOptions["ecmaVersion"];
}

export interface ModuleBodyTdzInfo {
  /** 表示“尚未初始化”的哨兵变量名。 */
  readonly sentinelName: string;
  /** 由宿主 `var` 承接、需要保留 TDZ 的导出词法绑定名。 */
  readonly names: readonly string[];
  /** 需要在桥接 setter 里保持不可重赋值的顶层 `const` 绑定名。 */
  readonly constNames: readonly string[];
}

export interface ModuleBodyRewriteResult {
  /** 改写后的 ESM 源码。 */
  readonly code: string;
  /** 生成的顶层虚拟函数名，用 `functionName` 交给 `obfuscate()`。 */
  readonly functionName: string;
  /** 被外抛到模块顶层、需要桥接的绑定名。 */
  readonly exportedNames: readonly string[];
  /** 需要由宿主桥接模拟 TDZ 的顶层词法绑定。 */
  readonly tdz?: ModuleBodyTdzInfo;
}

function bymError(message: string, node?: Node): never {
  const diagnostic = error(
    "BYVM001",
    message,
    node ? { start: node.start, end: node.end } : undefined,
  );
  throw new ByteveilError(`byteveil: ${message}`, [diagnostic]);
}

/** 取出单个标识符的名字；不是标识符或没有名字时返回 null。 */
function identifierName(node: Node | undefined): string | null {
  if (!node || node.type !== "Identifier") return null;
  const name = field(node, "name");
  return typeof name === "string" ? name : null;
}

/** 取表达式源码文本；序列表达式保留括号，避免拼接后改变优先级。 */
function sourceExpression(node: Node, source: string): string {
  const text = source.slice(node.start, node.end);
  return node.type === "SequenceExpression" ? `(${text})` : text;
}

/** 是否属于会由命名求值推断 `.name` 的匿名函数定义。 */
function isAnonymousFunctionDefinition(node: Node): boolean {
  if (node.type === "ArrowFunctionExpression") return true;
  if (node.type === "FunctionExpression" || node.type === "ClassExpression") {
    return asNode(field(node, "id")) === undefined;
  }
  return false;
}

/**
 * 匿名函数 / 类的名字推断只发生在赋值、声明和属性定义等位置。
 * 改写后初始值会变成 helper 参数或解构默认值，这里用属性键临时补回 `.name`。
 */
function preserveInferredName(
  node: Node,
  source: string,
  name: string | null,
): string {
  const text = sourceExpression(node, source);
  if (name === null || !isAnonymousFunctionDefinition(node)) return text;
  const key = JSON.stringify(name);
  return `{ ${key}: ${text} }[${key}]`;
}

/** 递归收集绑定模式里的标识符名（支持解构、默认值与 rest）。 */
function collectPatternNames(node: Node | undefined, names: Set<string>): void {
  if (!node) return;
  switch (node.type) {
    case "Identifier": {
      const name = field(node, "name");
      if (typeof name === "string") names.add(name);
      break;
    }
    case "ObjectPattern": {
      const properties = field(node, "properties");
      if (!Array.isArray(properties)) break;
      for (const item of properties) {
        const prop = asNode(item);
        if (!prop) continue;
        if (prop.type === "RestElement") {
          collectPatternNames(asNode(field(prop, "argument")), names);
        } else {
          collectPatternNames(asNode(field(prop, "value")), names);
        }
      }
      break;
    }
    case "ArrayPattern": {
      const elements = field(node, "elements");
      if (!Array.isArray(elements)) break;
      for (const item of elements) {
        if (!item) continue;
        collectPatternNames(asNode(item), names);
      }
      break;
    }
    case "AssignmentPattern": {
      collectPatternNames(asNode(field(node, "left")), names);
      break;
    }
    case "RestElement": {
      collectPatternNames(asNode(field(node, "argument")), names);
      break;
    }
    default:
      break;
  }
}

/** 收集一个 export/import 声明里所有 specifier 的本地名。 */
function specifierLocalNames(node: Node): string[] {
  const specifiers = field(node, "specifiers");
  if (!Array.isArray(specifiers)) return [];
  const names: string[] = [];
  for (const spec of specifiers) {
    const local = asNode(field(spec as Node, "local"));
    const name = identifierName(local);
    if (name !== null) names.push(name);
  }
  return names;
}

/**
 * 顶层 `await` / `yield` / `arguments` 在模块里没有对应绑定，但包进函数后都会
 * 变成虚拟函数自己的绑定，属于静默语义变化。这里在构建期直接拒绝。
 *
 * 箭头函数不绑定 `arguments`，因此它不会屏蔽顶层对 `arguments` 的引用。
 */
function checkTopLevelRestrictions(root: Node): void {
  const visit = (
    node: Node,
    parent: Node | null,
    parentKey: string | null,
    functionDepth: number,
    argumentsDepth: number,
  ): void => {
    if (functionDepth === 0) {
      if (node.type === "AwaitExpression") {
        bymError("模块体虚拟化不支持顶层 await", node);
      }
      if (node.type === "YieldExpression") {
        bymError("模块体虚拟化不支持顶层 yield", node);
      }
    }
    if (
      argumentsDepth === 0 &&
      node.type === "Identifier" &&
      field(node, "name") === "arguments" &&
      isArgumentsReference(parent, parentKey)
    ) {
      bymError("模块体虚拟化不支持在顶层引用 arguments", node);
    }

    const isFunction =
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression";
    const nextFunctionDepth = isFunction ? functionDepth + 1 : functionDepth;
    const nextArgumentsDepth =
      isFunction && node.type !== "ArrowFunctionExpression"
        ? argumentsDepth + 1
        : argumentsDepth;

    for (const key of Object.keys(node)) {
      if (
        key === "type" ||
        key === "start" ||
        key === "end" ||
        key === "range" ||
        key === "loc" ||
        key === "raw"
      ) {
        continue;
      }
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          const child = asNode(item);
          if (child) {
            visit(child, node, key, nextFunctionDepth, nextArgumentsDepth);
          }
        }
      } else {
        const child = asNode(value);
        if (child) {
          visit(child, node, key, nextFunctionDepth, nextArgumentsDepth);
        }
      }
    }
  };
  visit(root, null, null, 0, 0);
}

/** 判断标识符是否真的在引用 `arguments`，而不是属性名或标签。 */
function isArgumentsReference(
  parent: Node | null,
  parentKey: string | null,
): boolean {
  if (!parent || parentKey === null) return true;
  if (parent.type === "MemberExpression") {
    return !(parentKey === "property" && field(parent, "computed") !== true);
  }
  if (parent.type === "Property") {
    const shorthand = field(parent, "shorthand") === true;
    return !(
      parentKey === "key" &&
      field(parent, "computed") !== true &&
      !shorthand
    );
  }
  if (
    parent.type === "MethodDefinition" ||
    parent.type === "PropertyDefinition"
  ) {
    return !(parentKey === "key" && field(parent, "computed") !== true);
  }
  if (
    parent.type === "LabeledStatement" ||
    parent.type === "BreakStatement" ||
    parent.type === "ContinueStatement"
  ) {
    return parentKey !== "label";
  }
  return true;
}

type StatementKind =
  "import" | "pureExport" | "exportDecl" | "exportDefault" | "body";

interface ClassifiedStatement {
  readonly node: Node;
  readonly kind: StatementKind;
}

function classify(node: Node): ClassifiedStatement {
  switch (node.type) {
    case "ImportDeclaration":
      return { node, kind: "import" };
    case "ExportAllDeclaration":
      return { node, kind: "pureExport" };
    case "ExportDefaultDeclaration":
      return { node, kind: "exportDefault" };
    case "ExportNamedDeclaration": {
      if (field(node, "source") !== null) {
        // `export { a } from "m"` 只依赖外部模块，没有本地绑定要搬。
        return { node, kind: "pureExport" };
      }
      const declaration = asNode(field(node, "declaration"));
      if (!declaration) {
        return { node, kind: "pureExport" };
      }
      if (
        declaration.type === "VariableDeclaration" ||
        declaration.type === "FunctionDeclaration" ||
        declaration.type === "ClassDeclaration"
      ) {
        return { node, kind: "exportDecl" };
      }
      return bymError(`不支持的导出声明类型: ${declaration.type}`, declaration);
    }
    default:
      return { node, kind: "body" };
  }
}

/**
 * 收集函数或模块根作用域里 `var` / 函数声明提升的名字。
 *
 * 遇到嵌套函数或类就停止递归：它们拥有自己的作用域，不参与外层提升。
 */
function collectVarScopedNames(body: Node, names: Set<string>): void {
  const visit = (node: Node): void => {
    switch (node.type) {
      case "FunctionDeclaration": {
        const id = asNode(field(node, "id"));
        if (id) collectPatternNames(id, names);
        return;
      }
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ClassDeclaration":
      case "ClassExpression":
        return;
      case "VariableDeclaration": {
        if (field(node, "kind") === "var") {
          const declarations = field(node, "declarations");
          if (Array.isArray(declarations)) {
            for (const item of declarations) {
              const declarator = asNode(item);
              if (declarator) {
                collectPatternNames(asNode(field(declarator, "id")), names);
              }
            }
          }
        }
        break;
      }
      default:
        break;
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(body);
}

/** 收集一个语句块直接声明的词法绑定名。 */
function collectLexicalNames(
  statements: readonly Node[],
  names: Set<string>,
): void {
  for (const stmt of statements) {
    if (stmt.type === "VariableDeclaration" && field(stmt, "kind") !== "var") {
      const declarations = field(stmt, "declarations");
      if (Array.isArray(declarations)) {
        for (const item of declarations) {
          const declarator = asNode(item);
          if (declarator) {
            collectPatternNames(asNode(field(declarator, "id")), names);
          }
        }
      }
    } else if (
      stmt.type === "ClassDeclaration" ||
      stmt.type === "FunctionDeclaration"
    ) {
      const id = asNode(field(stmt, "id"));
      if (id) collectPatternNames(id, names);
    }
  }
}

/**
 * 检查赋给顶层的 `const` 绑定的写入。
 *
 * 顶层 `const` 被搬到模块顶层的 `let` 后，写入才会静默成功；这里用简单的词法
 * 作用域栈排除同名遮蔽，确保只拒绝真正命中顶层绑定的写入。声明完成之前的写入
 * 由运行时 TDZ / const 检查处理，不能在这里拒绝：它可能在初始化前抛
 * ReferenceError，也可能藏在从未调用的函数里。
 */
function checkConstWrites(
  root: Node,
  constNames: ReadonlyMap<string, number>,
): void {
  if (constNames.size === 0) return;

  const isShadowed = (
    name: string,
    scopes: readonly Set<string>[],
  ): boolean => {
    for (const scope of scopes) {
      if (scope.has(name)) return true;
    }
    return false;
  };

  const checkTarget = (
    target: Node | undefined,
    scopeStack: readonly Set<string>[],
    errorNode: Node,
  ): void => {
    if (!target) return;
    switch (target.type) {
      case "Identifier": {
        const name = field(target, "name");
        if (typeof name === "string" && !isShadowed(name, scopeStack)) {
          const initializedAt = constNames.get(name);
          if (initializedAt !== undefined && errorNode.start >= initializedAt) {
            bymError(`不能写入模块体虚拟化的 const 绑定 "${name}"`, errorNode);
          }
        }
        break;
      }
      case "ObjectPattern": {
        const properties = field(target, "properties");
        if (!Array.isArray(properties)) break;
        for (const item of properties) {
          const prop = asNode(item);
          if (!prop) continue;
          if (prop.type === "RestElement") {
            checkTarget(asNode(field(prop, "argument")), scopeStack, errorNode);
          } else {
            checkTarget(asNode(field(prop, "value")), scopeStack, errorNode);
          }
        }
        break;
      }
      case "ArrayPattern": {
        const elements = field(target, "elements");
        if (!Array.isArray(elements)) break;
        for (const item of elements) {
          if (!item) continue;
          checkTarget(asNode(item), scopeStack, errorNode);
        }
        break;
      }
      case "AssignmentPattern": {
        checkTarget(asNode(field(target, "left")), scopeStack, errorNode);
        break;
      }
      case "RestElement": {
        checkTarget(asNode(field(target, "argument")), scopeStack, errorNode);
        break;
      }
      default:
        // MemberExpression 等不是绑定目标。
        break;
    }
  };

  const visit = (node: Node, scopeStack: readonly Set<string>[]): void => {
    switch (node.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const inner = new Set<string>();
        if (node.type === "FunctionExpression") {
          collectPatternNames(asNode(field(node, "id")), inner);
        }
        const params = field(node, "params");
        if (Array.isArray(params)) {
          for (const param of params) {
            collectPatternNames(asNode(param), inner);
          }
        }
        const body = asNode(field(node, "body"));
        if (body) collectVarScopedNames(body, inner);
        const next = [...scopeStack, inner];
        // 参数默认值也在新的函数作用域里求值。
        if (Array.isArray(params)) {
          for (const param of params) {
            const p = asNode(param);
            if (p) visit(p, next);
          }
        }
        if (body) visit(body, next);
        return;
      }
      case "BlockStatement": {
        const names = new Set<string>();
        const statements = field(node, "body");
        if (Array.isArray(statements)) {
          const nodes = statements
            .map((item) => asNode(item))
            .filter((item): item is Node => item !== undefined);
          collectLexicalNames(nodes, names);
          const next = [...scopeStack, names];
          for (const stmt of nodes) visit(stmt, next);
        } else {
          for (const child of childNodes(node)) visit(child, scopeStack);
        }
        return;
      }
      case "ForStatement": {
        const names = new Set<string>();
        const init = asNode(field(node, "init"));
        if (
          init &&
          init.type === "VariableDeclaration" &&
          field(init, "kind") !== "var"
        ) {
          const declarations = field(init, "declarations");
          if (Array.isArray(declarations)) {
            for (const item of declarations) {
              const declarator = asNode(item);
              if (declarator) {
                collectPatternNames(asNode(field(declarator, "id")), names);
              }
            }
          }
        }
        const next = [...scopeStack, names];
        for (const child of childNodes(node)) visit(child, next);
        return;
      }
      case "ForInStatement":
      case "ForOfStatement": {
        const names = new Set<string>();
        const left = asNode(field(node, "left"));
        if (
          left &&
          left.type === "VariableDeclaration" &&
          field(left, "kind") !== "var"
        ) {
          const declarations = field(left, "declarations");
          if (Array.isArray(declarations)) {
            for (const item of declarations) {
              const declarator = asNode(item);
              if (declarator) {
                collectPatternNames(asNode(field(declarator, "id")), names);
              }
            }
          }
        } else if (left && left.type !== "VariableDeclaration") {
          checkTarget(left, scopeStack, node);
        }
        const next = [...scopeStack, names];
        for (const child of childNodes(node)) visit(child, next);
        return;
      }
      case "CatchClause": {
        const names = new Set<string>();
        collectPatternNames(asNode(field(node, "param")), names);
        const next = [...scopeStack, names];
        for (const child of childNodes(node)) visit(child, next);
        return;
      }
      case "SwitchStatement": {
        // 所有 case 共享同一个块级作用域；只收集词法声明，var 已由外层函数收集。
        const names = new Set<string>();
        const cases = field(node, "cases");
        if (Array.isArray(cases)) {
          for (const item of cases) {
            const switchCase = asNode(item);
            const consequent = switchCase
              ? field(switchCase, "consequent")
              : null;
            if (Array.isArray(consequent)) {
              const nodes = consequent
                .map((entry) => asNode(entry))
                .filter((entry): entry is Node => entry !== undefined);
              collectLexicalNames(nodes, names);
            }
          }
        }
        const next = [...scopeStack, names];
        for (const child of childNodes(node)) visit(child, next);
        return;
      }
      case "StaticBlock": {
        // 类静态块有自己的 var / 词法作用域，不是外层函数。
        const names = new Set<string>();
        const statements = field(node, "body");
        if (Array.isArray(statements)) {
          const nodes = statements
            .map((item) => asNode(item))
            .filter((item): item is Node => item !== undefined);
          collectLexicalNames(nodes, names);
          collectVarScopedNames(node, names);
          const next = [...scopeStack, names];
          for (const stmt of nodes) visit(stmt, next);
        } else {
          for (const child of childNodes(node)) visit(child, scopeStack);
        }
        return;
      }
      case "AssignmentExpression": {
        const left = asNode(field(node, "left"));
        checkTarget(left, scopeStack, node);
        break;
      }
      case "UpdateExpression": {
        const argument = asNode(field(node, "argument"));
        checkTarget(argument, scopeStack, node);
        break;
      }
      default:
        break;
    }
    for (const child of childNodes(node)) visit(child, scopeStack);
  };
  visit(root, []);
}

/**
 * 把绑定模式改写成赋值目标，每个绑定都写到临时对象的访问器上。
 *
 * 访问器立即调用初始化 helper，因此解构从左到右的初始化顺序和后面的默认值
 * 读取前面的绑定都与原生一致；闭包捕获的是宿主活绑定，不是块内临时变量。
 */
function bindingPatternToTarget(
  node: Node,
  source: string,
  targetName: string,
): string {
  switch (node.type) {
    case "Identifier":
      return `${targetName}[${JSON.stringify(String(field(node, "name")))}]`;
    case "ObjectPattern": {
      const properties = field(node, "properties");
      if (!Array.isArray(properties)) {
        bymError("解构模式缺少 properties", node);
      }
      const parts = properties.map((item) => {
        const prop = asNode(item);
        if (!prop) return "";
        if (prop.type === "RestElement") {
          const argument = asNode(field(prop, "argument"));
          if (!argument) bymError("解构 rest 缺少目标", prop);
          return `...${bindingPatternToTarget(argument, source, targetName)}`;
        }
        const key = asNode(field(prop, "key"));
        const value = asNode(field(prop, "value"));
        if (!key || !value) bymError("解构属性缺少 key 或 value", prop);
        const keyText =
          field(prop, "computed") === true
            ? `[${source.slice(key.start, key.end)}]`
            : key.type === "Identifier"
              ? `[${JSON.stringify(String(field(key, "name")))}]`
              : `[${source.slice(key.start, key.end)}]`;
        return `${keyText}: ${bindingPatternToTarget(value, source, targetName)}`;
      });
      return `{ ${parts.join(", ")} }`;
    }
    case "ArrayPattern": {
      const elements = field(node, "elements");
      if (!Array.isArray(elements)) {
        bymError("数组解构模式缺少 elements", node);
      }
      const parts = elements.map((item) => {
        const element = asNode(item);
        return element
          ? bindingPatternToTarget(element, source, targetName)
          : "";
      });
      return `[${parts.join(", ")}]`;
    }
    case "AssignmentPattern": {
      const left = asNode(field(node, "left"));
      const right = asNode(field(node, "right"));
      if (!left || !right) bymError("默认值模式缺少左右两侧", node);
      return `${bindingPatternToTarget(left, source, targetName)} = ${preserveInferredName(right, source, identifierName(left))}`;
    }
    case "RestElement": {
      const argument = asNode(field(node, "argument"));
      if (!argument) bymError("rest 模式缺少目标", node);
      return `...${bindingPatternToTarget(argument, source, targetName)}`;
    }
    default:
      bymError(`不支持的绑定模式: ${node.type}`, node);
  }
}

/**
 * 把一个顶层变量声明改写成虚拟函数体内的赋值语句，并登记需要提升到模块顶层
 * 的绑定。多个 declarator 拆成独立语句，求值顺序保持不变。
 * 返回是否用到了解构目标对象。
 */
function rewriteVariableDeclaration(
  declaration: Node,
  source: string,
  hostNames: Set<string>,
  tdzNames: Set<string>,
  vmParts: string[],
  initName: string,
  patternTargetName: string,
  patternHelperName: string,
): boolean {
  const declarators = field(declaration, "declarations");
  if (!Array.isArray(declarators)) {
    bymError("变量声明缺少 declarators", declaration);
  }
  const kindValue = field(declaration, "kind");
  const kind = typeof kindValue === "string" ? kindValue : "const";
  let usesPatternTarget = false;
  for (const item of declarators) {
    const declarator = asNode(item);
    if (!declarator) continue;
    const id = asNode(field(declarator, "id"));
    if (!id) bymError("变量声明缺少绑定目标", declarator);
    const names = new Set<string>();
    collectPatternNames(id, names);
    for (const name of names) {
      hostNames.add(name);
      if (kind !== "var") tdzNames.add(name);
    }
    const init = asNode(field(declarator, "init"));
    const idText = source.slice(id.start, id.end);
    const initText = init ? sourceExpression(init, source) : null;
    if (kind === "var") {
      if (initText === null) continue;
      if (id.type === "Identifier") {
        const name = String(field(id, "name"));
        const valueText = init
          ? preserveInferredName(init, source, name)
          : initText;
        vmParts.push(`${name} = ${valueText};`);
      } else {
        vmParts.push(`(${idText} = ${initText});`);
      }
      continue;
    }
    if (id.type === "Identifier") {
      // 简单绑定直接调用初始化 helper：初始值里的闭包捕获宿主活绑定，
      // 声明前的读取/写入仍由桥接的 sentinel 检查抛 TDZ ReferenceError。
      const name = String(field(id, "name"));
      const valueText = init
        ? preserveInferredName(init, source, name)
        : "void 0";
      vmParts.push(`${initName}(${JSON.stringify(name)}, ${valueText});`);
      continue;
    }
    if (initText === null) {
      bymError("解构声明缺少初始值", declarator);
    }
    usesPatternTarget = true;
    const setterLines = [...names]
      .map(
        (name) =>
          `${patternHelperName}(${patternTargetName}, ${JSON.stringify(name)});`,
      )
      .join("\n");
    const target = bindingPatternToTarget(id, source, patternTargetName);
    vmParts.push(`${setterLines}\n(${target} = ${initText});`);
  }
  return usesPatternTarget;
}

/** 收集嵌套在顶层语句块 / 循环里、且需要提升到宿主层的模块级 `var` 绑定名。 */
function collectNestedModuleVarNames(
  node: Node,
  exportedNames: ReadonlySet<string>,
  names: Set<string>,
): void {
  const visit = (current: Node): void => {
    switch (current.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ClassDeclaration":
      case "ClassExpression":
        return;
      case "VariableDeclaration": {
        if (field(current, "kind") === "var") {
          const declarations = field(current, "declarations");
          const declared = new Set<string>();
          if (Array.isArray(declarations)) {
            for (const item of declarations) {
              const declarator = asNode(item);
              if (declarator) {
                collectPatternNames(asNode(field(declarator, "id")), declared);
              }
            }
          }
          // 只要一个声明里有导出绑定，就整条声明提升，避免混合声明拆半。
          if ([...declared].some((name) => exportedNames.has(name))) {
            for (const name of declared) names.add(name);
          }
        }
        return;
      }
      default:
        break;
    }
    for (const child of childNodes(current)) visit(child);
  };
  visit(node);
}

/** 把嵌套的 `var` 声明改写成赋值表达式文本，保留求值顺序。 */
function varDeclarationExpression(node: Node, source: string): string {
  const declarations = field(node, "declarations");
  if (!Array.isArray(declarations)) return "";
  const parts: string[] = [];
  for (const item of declarations) {
    const declarator = asNode(item);
    if (!declarator) continue;
    const init = asNode(field(declarator, "init"));
    if (!init) continue;
    const id = asNode(field(declarator, "id"));
    if (!id) continue;
    const initText = sourceExpression(init, source);
    if (id.type === "Identifier") {
      const name = String(field(id, "name"));
      parts.push(`${name} = ${preserveInferredName(init, source, name)}`);
    } else {
      parts.push(`(${source.slice(id.start, id.end)} = ${initText})`);
    }
  }
  return parts.join(", ");
}

/**
 * 把顶层语句里嵌套的 `var` 声明改写为对外层模块绑定的赋值。
 *
 * `var` 的绑定属于模块作用域，但搬进虚拟函数后会被函数作用域截获；这里先由
 * 调用方把名字提升到模块顶层 `let`，再把声明本身改成赋值，让 VM 通过宿主桥接
 * 写入同一份绑定。
 */
function rewriteNestedModuleVars(
  root: Node,
  source: string,
  liftedNames: ReadonlySet<string>,
): string {
  const edits: SourceEdit[] = [];

  const visit = (
    node: Node,
    parent: Node | null,
    parentKey: string | null,
  ): void => {
    switch (node.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ClassDeclaration":
      case "ClassExpression":
        return;
      case "VariableDeclaration": {
        if (field(node, "kind") !== "var" || node === root) return;
        const declared = new Set<string>();
        const declarations = field(node, "declarations");
        if (Array.isArray(declarations)) {
          for (const item of declarations) {
            const declarator = asNode(item);
            if (declarator) {
              collectPatternNames(asNode(field(declarator, "id")), declared);
            }
          }
        }
        if (![...declared].some((name) => liftedNames.has(name))) return;
        const expr = varDeclarationExpression(node, source);
        let replacement: string;
        if (parent?.type === "ForStatement" && parentKey === "init") {
          replacement = expr || "void 0";
        } else if (
          (parent?.type === "ForInStatement" ||
            parent?.type === "ForOfStatement") &&
          parentKey === "left"
        ) {
          const declarations = field(node, "declarations");
          const first = Array.isArray(declarations)
            ? asNode(declarations[0])
            : undefined;
          const id = first ? asNode(field(first, "id")) : undefined;
          if (!id) bymError("for-in/of 的 var 声明缺少绑定目标", node);
          replacement = source.slice(id.start, id.end);
        } else {
          replacement = expr ? `${expr};` : ";";
        }
        edits.push({
          start: node.start - root.start,
          end: node.end - root.start,
          replacement,
        });
        return;
      }
      default:
        break;
    }
    for (const key of Object.keys(node)) {
      if (
        key === "type" ||
        key === "start" ||
        key === "end" ||
        key === "range" ||
        key === "loc" ||
        key === "raw"
      ) {
        continue;
      }
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          const child = asNode(item);
          if (child) visit(child, node, key);
        }
      } else {
        const child = asNode(value);
        if (child) visit(child, node, key);
      }
    }
  };
  visit(root, null, null);

  if (edits.length === 0) return source.slice(root.start, root.end);
  return applyEdits(source.slice(root.start, root.end), edits);
}

/**
 * 保留 `import` / `export`，把其余顶层语句搬进一个虚拟函数。
 *
 * 不支持的语法会在构建期抛出带 `BYVM001` 的 `ByteveilError`，避免静默改变
 * 模块语义。
 */
export function rewriteModuleBody(
  source: string,
  options: ModuleBodyRewriteOptions = {},
): ModuleBodyRewriteResult {
  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: options.sourceType ?? "module",
    ecmaVersion: options.ecmaVersion ?? "latest",
    preserveComments: false,
  });
  if (ast.sourceType !== "module") {
    bymError("模块体虚拟化要求 sourceType 为 module");
  }

  const statements = ast.body.map(classify);

  // 所有生成名都要避开源码里已有标识符，防止覆盖用户绑定。
  const usedNames = new Set<string>();
  walk(ast, (node) => {
    if (node.type === "Identifier") {
      const name = field(node, "name");
      if (typeof name === "string") usedNames.add(name);
    }
  });
  const pickName = (base: string): string => {
    let name = base;
    for (let suffix = 1; usedNames.has(name); suffix += 1) {
      name = `${base}${suffix}`;
    }
    usedNames.add(name);
    return name;
  };
  const functionName = pickName("__bv_module");
  const sentinelName = pickName("__bv_tdz");
  const initName = pickName("__bv_init");
  const initNameParam = pickName("__bv_name");
  const initValueParam = pickName("__bv_value");
  const patternTargetName = pickName("__bv_pattern_target");
  const patternHelperName = pickName("__bv_pattern");
  const defaultExportName = pickName("__bv_default");

  // 收集导出名，以及需要生成 `export { ... }` 子句的直接导出声明。带 source
  // 的 re-export 没有本地绑定，不能把 local 名误当成模块内导出。
  const exportedNames = new Set<string>();
  const declarationExportNames = new Set<string>();
  for (const stmt of statements) {
    if (stmt.kind === "import") continue;
    if (stmt.kind === "pureExport") {
      if (
        stmt.node.type === "ExportNamedDeclaration" &&
        field(stmt.node, "source") === null
      ) {
        for (const name of specifierLocalNames(stmt.node)) {
          exportedNames.add(name);
        }
      }
      continue;
    }
    if (stmt.kind === "exportDecl") {
      const declaration = asNode(field(stmt.node, "declaration"));
      if (!declaration) continue;
      if (declaration.type === "VariableDeclaration") {
        const declarators = field(declaration, "declarations");
        if (Array.isArray(declarators)) {
          for (const item of declarators) {
            const declarator = asNode(item);
            if (!declarator) continue;
            const names = new Set<string>();
            collectPatternNames(asNode(field(declarator, "id")), names);
            for (const name of names) {
              exportedNames.add(name);
              declarationExportNames.add(name);
            }
          }
        }
      } else {
        const name = identifierName(asNode(field(declaration, "id")));
        if (name !== null) {
          exportedNames.add(name);
          declarationExportNames.add(name);
        }
      }
      continue;
    }
    if (stmt.kind === "exportDefault") {
      const declaration = asNode(field(stmt.node, "declaration"));
      const explicitName =
        declaration &&
        (declaration.type === "FunctionDeclaration" ||
          declaration.type === "ClassDeclaration")
          ? identifierName(asNode(field(declaration, "id")))
          : null;
      const name = explicitName ?? defaultExportName;
      exportedNames.add(name);
      declarationExportNames.add(`${name} as default`);
    }
  }

  // 模块的顶层 const 绑定会被改写为 let，记录声明完成位置与名字：之后的静态
  // 写入在这里拒绝，声明完成之前与动态调用交给运行时的 TDZ / const 桥接检查。
  const topLevelConstNames = new Map<string, number>();
  const recordConstDeclaration = (declaration: Node): void => {
    if (field(declaration, "kind") !== "const") return;
    const declarators = field(declaration, "declarations");
    if (!Array.isArray(declarators)) return;
    for (const item of declarators) {
      const declarator = asNode(item);
      if (!declarator) continue;
      const names = new Set<string>();
      collectPatternNames(asNode(field(declarator, "id")), names);
      // 以 declarator 结束位置作为初始化完成点：初始化表达式自身的写入仍处在
      // TDZ，交给运行时桥接抛 ReferenceError。
      for (const name of names) topLevelConstNames.set(name, declarator.end);
    }
  };
  for (const stmt of statements) {
    if (stmt.kind === "exportDecl") {
      const declaration = asNode(field(stmt.node, "declaration"));
      if (declaration) recordConstDeclaration(declaration);
    } else if (
      stmt.kind === "body" &&
      stmt.node.type === "VariableDeclaration"
    ) {
      recordConstDeclaration(stmt.node);
    }
  }
  checkConstWrites(ast, topLevelConstNames);

  const hostNames = new Set<string>();
  const tdzNames = new Set<string>();
  const vmParts: string[] = [];
  const hoistedFunctionParts: string[] = [];
  const movedNodes: Node[] = [];

  // 只有导出绑定需要提升到宿主层；非导出声明留在虚拟函数内部由 VM 着色成局部绑定。
  const declarationHasExportedBinding = (declaration: Node): boolean => {
    if (declaration.type === "VariableDeclaration") {
      const declarators = field(declaration, "declarations");
      if (!Array.isArray(declarators)) return false;
      for (const item of declarators) {
        const declarator = asNode(item);
        if (!declarator) continue;
        const names = new Set<string>();
        collectPatternNames(asNode(field(declarator, "id")), names);
        if ([...names].some((name) => exportedNames.has(name))) return true;
      }
      return false;
    }
    if (
      declaration.type === "FunctionDeclaration" ||
      declaration.type === "ClassDeclaration"
    ) {
      const name = identifierName(asNode(field(declaration, "id")));
      return name !== null && exportedNames.has(name);
    }
    return false;
  };

  // 顶层语句块 / 循环里的 `var` 也是模块级绑定，但只有导出绑定需要改写成宿主赋值。
  for (const stmt of statements) {
    if (stmt.kind !== "body") continue;
    const node = stmt.node;
    if (
      node.type === "VariableDeclaration" ||
      node.type === "FunctionDeclaration" ||
      node.type === "ClassDeclaration"
    ) {
      continue;
    }
    collectNestedModuleVarNames(node, exportedNames, hostNames);
  }

  let usesPatternTarget = false;

  const addFunctionDeclaration = (
    declaration: Node,
    wrapper: Node,
    name: string,
  ): void => {
    hostNames.add(name);
    const fnId = asNode(field(declaration, "id"));
    const fnText = fnId
      ? source.slice(declaration.start, fnId.start) +
        source.slice(fnId.end, declaration.end)
      : source.slice(declaration.start, declaration.end);
    const isAnonymousDefault =
      wrapper.type === "ExportDefaultDeclaration" && fnId === undefined;
    const valueText = isAnonymousDefault
      ? `{ default: ${fnText} }.default`
      : fnText;
    hoistedFunctionParts.push(`${name} = ${valueText};`);
    movedNodes.push(wrapper);
  };

  const addClassDeclaration = (
    declaration: Node,
    wrapper: Node,
    name: string,
  ): void => {
    hostNames.add(name);
    tdzNames.add(name);
    const id = asNode(field(declaration, "id"));
    const classText = source.slice(declaration.start, declaration.end);
    const declarationText = id
      ? classText
      : `var ${name} = { default: ${classText} }.default;`;
    vmParts.push(
      `{\n  ${declarationText}\n  ${initName}(${JSON.stringify(name)}, ${name});\n}`,
    );
    movedNodes.push(wrapper);
  };

  const rewriteExportDeclaration = (declaration: Node, wrapper: Node): void => {
    if (declaration.type === "VariableDeclaration") {
      usesPatternTarget =
        rewriteVariableDeclaration(
          declaration,
          source,
          hostNames,
          tdzNames,
          vmParts,
          initName,
          patternTargetName,
          patternHelperName,
        ) || usesPatternTarget;
      movedNodes.push(wrapper);
      return;
    }
    if (declaration.type === "FunctionDeclaration") {
      const name = identifierName(asNode(field(declaration, "id")));
      if (name === null) {
        bymError("模块体虚拟化的函数声明缺少名字", declaration);
      }
      addFunctionDeclaration(declaration, wrapper, name);
      return;
    }
    if (declaration.type === "ClassDeclaration") {
      const name = identifierName(asNode(field(declaration, "id")));
      if (name === null) {
        bymError("模块体虚拟化的类声明缺少名字", declaration);
      }
      addClassDeclaration(declaration, wrapper, name);
      return;
    }
    bymError(`不支持的导出声明类型: ${declaration.type}`, declaration);
  };

  for (const stmt of statements) {
    switch (stmt.kind) {
      case "import":
      case "pureExport":
        continue;
      case "exportDecl": {
        checkTopLevelRestrictions(stmt.node);
        const declaration = asNode(field(stmt.node, "declaration"));
        if (!declaration) {
          bymError("导出声明缺少 declaration", stmt.node);
        }
        rewriteExportDeclaration(declaration, stmt.node);
        continue;
      }
      case "exportDefault": {
        checkTopLevelRestrictions(stmt.node);
        const declaration = asNode(field(stmt.node, "declaration"));
        if (!declaration) {
          bymError("默认导出缺少 declaration", stmt.node);
        }
        if (
          declaration.type === "FunctionDeclaration" ||
          declaration.type === "ClassDeclaration"
        ) {
          const name =
            identifierName(asNode(field(declaration, "id"))) ??
            defaultExportName;
          if (declaration.type === "FunctionDeclaration") {
            addFunctionDeclaration(declaration, stmt.node, name);
          } else {
            addClassDeclaration(declaration, stmt.node, name);
          }
        } else {
          // 默认导出表达式没有用户可引用的绑定，也不需要 TDZ；直接通过桥接
          // 赋值即可。包一层属性键让匿名函数/类保留原生推断名 "default"。
          hostNames.add(defaultExportName);
          const exprText = preserveInferredName(declaration, source, "default");
          vmParts.push(`${defaultExportName} = ${exprText};`);
          movedNodes.push(stmt.node);
        }
        continue;
      }
      case "body": {
        const node = stmt.node;
        if (node.type === "VariableDeclaration") {
          checkTopLevelRestrictions(node);
          if (declarationHasExportedBinding(node)) {
            usesPatternTarget =
              rewriteVariableDeclaration(
                node,
                source,
                hostNames,
                tdzNames,
                vmParts,
                initName,
                patternTargetName,
                patternHelperName,
              ) || usesPatternTarget;
          } else {
            vmParts.push(source.slice(node.start, node.end));
          }
          movedNodes.push(node);
          continue;
        }
        if (node.type === "FunctionDeclaration") {
          checkTopLevelRestrictions(node);
          const name = identifierName(asNode(field(node, "id")));
          if (name === null) {
            bymError("模块体虚拟化的函数声明缺少名字", node);
          }
          if (declarationHasExportedBinding(node)) {
            // 函数声明有提升语义：去掉函数名变成匿名函数表达式，避免命名函数
            // 表达式内部的不可变自绑定遮蔽模块绑定。
            addFunctionDeclaration(node, node, name);
          } else {
            vmParts.push(source.slice(node.start, node.end));
            movedNodes.push(node);
          }
          continue;
        }
        if (node.type === "ClassDeclaration") {
          checkTopLevelRestrictions(node);
          const name = identifierName(asNode(field(node, "id")));
          if (name === null) {
            bymError("模块体虚拟化的类声明缺少名字", node);
          }
          if (declarationHasExportedBinding(node)) {
            addClassDeclaration(node, node, name);
          } else {
            vmParts.push(source.slice(node.start, node.end));
            movedNodes.push(node);
          }
          continue;
        }
        checkTopLevelRestrictions(node);
        vmParts.push(rewriteNestedModuleVars(node, source, hostNames));
        movedNodes.push(node);
        continue;
      }
    }
  }

  if (movedNodes.length === 0) {
    bymError("模块体虚拟化没有可虚拟化的顶层语句");
  }
  const anchored = [...movedNodes].sort((a, b) => a.start - b.start)[0];

  const hostDeclLines: string[] = [];
  if (hostNames.size > 0) {
    const declarations = [...hostNames].map((name) =>
      tdzNames.has(name) ? `${name} = ${sentinelName}` : name,
    );
    // 生成代码可能插在前置转译之后，用 var 避免旧目标残留 let / const；
    // 模块顶层的 var 仍是模块作用域，导出与桥接语义不变。
    if (tdzNames.size > 0) hostDeclLines.push(`var ${sentinelName} = {};`);
    hostDeclLines.push(`var ${declarations.join(", ")};`);
  }
  // 每个绑定一个 case，比逐行 if 更短；返回仍然只结束当前初始化调用。
  const initHelper =
    tdzNames.size > 0
      ? `function ${initName}(${initNameParam}, ${initValueParam}) {\n  switch (${initNameParam}) {\n${[
          ...tdzNames,
        ]
          .map(
            (name) =>
              `    case ${JSON.stringify(name)}: ${name} = ${initValueParam}; return;`,
          )
          .join("\n")}\n  }\n}\n`
      : "";
  // 解构声明的属性 setter 由辅助函数统一生成，避免每个属性展开一整段 defineProperty。
  const patternHelper = usesPatternTarget
    ? `function ${patternHelperName}(target, key) {\n` +
      `  Object.defineProperty(target, key, { set: function (v) { ${initName}(key, v); }, configurable: true });\n` +
      `}\n`
    : "";
  const hostDecl =
    hostDeclLines.length > 0 ? `${hostDeclLines.join("\n")}\n` : "";
  const reExport =
    declarationExportNames.size > 0
      ? `export { ${[...declarationExportNames].join(", ")} };\n`
      : "";
  const bodyParts = [
    ...(usesPatternTarget ? [`var ${patternTargetName} = {};`] : []),
    ...hoistedFunctionParts,
    ...vmParts,
  ];
  // 导出子句放在虚拟化调用之后：先生成虚拟化初始值，再列出导出。
  const generated =
    hostDecl +
    initHelper +
    patternHelper +
    `function ${functionName}() {\n${bodyParts
      .join("\n")
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n}\n` +
    `${functionName}();\n` +
    reExport;

  const edits: SourceEdit[] = movedNodes.map((node) => ({
    start: node.start,
    end: node.end,
    replacement: node === anchored ? generated : "",
  }));

  let code = applyEdits(source, edits);
  // ESM 恒为严格代码；显式写一次指令，让下游的 strictContext 与宿主一致。
  const hasStrict = ast.body.some((stmt) => {
    if (stmt.type !== "ExpressionStatement") return false;
    const expr = asNode(field(stmt, "expression"));
    return expr?.type === "Literal" && field(expr, "value") === "use strict";
  });
  if (!hasStrict) {
    const newline = code.indexOf("\n");
    const insertAt = code.startsWith("#!") && newline !== -1 ? newline + 1 : 0;
    code = code.slice(0, insertAt) + `"use strict";\n` + code.slice(insertAt);
  }

  return {
    code,
    functionName,
    exportedNames: [...exportedNames],
    tdz:
      tdzNames.size > 0
        ? {
            sentinelName,
            names: [...tdzNames],
            constNames: [...tdzNames].filter((name) =>
              topLevelConstNames.has(name),
            ),
          }
        : undefined,
  };
}
