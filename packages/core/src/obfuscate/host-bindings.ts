/**
 * 宿主绑定：宿主作用域分析 + 把绑定接回 VM 的初始化代码。
 *
 * 这一层不是完整的 JS 作用域模型，只关心「目标位置能看到哪些宿主声明」。
 * 与 `analysis/scope` 的 VM 作用域分析互不依赖：那边分析被虚拟化的函数，
 * 这边分析包住产物的宿主模块。
 */

import { childNodes } from "../frontend/ast/visitor.js";
import {
  asNode,
  field,
  type FunctionLikeNode,
  type Node,
  type ProgramNode,
} from "../frontend/parser/ast-types.js";

/** 生成把导入绑定注入 VM 全局对象的初始化代码（`hostBindings: "off"` 的旧路径）。 */
export function buildLegacyGlobalsInit(
  globalsVar: string,
  names: readonly string[],
): string {
  const lines = names.map(
    (name) => `${globalsVar}[${JSON.stringify(name)}] = ${name};`,
  );
  return `var ${globalsVar} = Object.create(globalThis);\n${lines.join("\n")}\n`;
}

/** 需要模拟 TDZ 的顶层词法绑定信息。 */
export interface HostBridgeTdz {
  readonly sentinelVar: string;
  readonly names: ReadonlySet<string>;
  readonly constNames: ReadonlySet<string>;
}

/**
 * 生成宿主绑定的活桥接：每个名字一个 accessor，读写直达宿主作用域里的原绑定。
 *
 * 必须是 accessor，不能是取值拷贝：拷贝会让 `let` 的后续写入与 `import` 的活绑定
 * 全部失效。普通绑定的 `const` / `import` 写入报错由宿主引擎给出；模块体虚拟化中
 * 被改写成宿主 `var` 的顶层词法绑定使用哨兵值，通过 {@link HostBridgeTdz} 在读写时
 * 恢复 TDZ 的 ReferenceError。
 *
 * 两边都包一层 try：产物被搬到别的作用域后，绑定名在 accessor 里就变成未解析名，
 * 原生只会抛一句「K is not defined」，看不出是桥接失效。`errorVar` 把这种情况换成
 * 带名字与原因的 ReferenceError；setter 里的 `void name` 先读一次，避免非严格
 * 模式下 `K = v` 直接静默创建一个全局属性。
 */
export function buildHostBridge(
  globalsVar: string,
  names: readonly string[],
  errorVar: string,
  tdz?: HostBridgeTdz,
): string {
  if (names.length === 0) return "";
  const lines = names.map((name) => {
    const key = JSON.stringify(name);
    // setter 参数与 accessor 局部变量只需避开当前这一个被桥接的绑定名：
    // 每个 accessor 只引用自己的 name，同名会遮蔽它。
    const valueParam = name === "__bv_value" ? "__bv_value1" : "__bv_value";
    const localValue =
      name === "__bv_bridge_value" ? "__bv_bridge_value1" : "__bv_bridge_value";
    const localCurrent =
      name === "__bv_bridge_current"
        ? "__bv_bridge_current1"
        : "__bv_bridge_current";
    if (tdz?.names.has(name)) {
      // 接入转译后的产物时注入代码不会再被降级，局部声明统一用 var。
      return (
        `Object.defineProperty(${globalsVar}, ${key}, ` +
        `{ get: function () { var ${localValue}; try { ${localValue} = ${name}; } catch (e) { throw ${errorVar}(${key}, e); } ` +
        `if (${localValue} === ${tdz.sentinelVar}) throw new ReferenceError("Cannot access '" + ${key} + "' before initialization"); return ${localValue}; }, ` +
        `set: function (${valueParam}) { var ${localCurrent}; try { ${localCurrent} = ${name}; } catch (e) { throw ${errorVar}(${key}, e); } ` +
        `if (${localCurrent} === ${tdz.sentinelVar}) throw new ReferenceError("Cannot access '" + ${key} + "' before initialization"); ` +
        (tdz.constNames.has(name)
          ? `throw new TypeError("Assignment to constant variable."); `
          : `try { ${name} = ${valueParam}; } catch (e) { throw ${errorVar}(${key}, e); } `) +
        `}, ` +
        `configurable: true });`
      );
    }
    return (
      `Object.defineProperty(${globalsVar}, ${key}, ` +
      `{ get: function () { try { return ${name}; } catch (e) { throw ${errorVar}(${key}, e); } }, ` +
      `set: function (${valueParam}) { try { void ${name}; ${name} = ${valueParam}; } catch (e) { throw ${errorVar}(${key}, e); } }, ` +
      `configurable: true });`
    );
  });
  const helper =
    `function ${errorVar}(name, cause) {\n` +
    `  if (cause && cause.name === "ReferenceError") {\n` +
    `    return new ReferenceError('byteveil: host binding "' + name + '" is unreachable from the bridge; the output is probably outside the module scope that declares it. ' + cause.message);\n` +
    `  }\n` +
    `  return cause;\n` +
    `}\n`;
  return `var ${globalsVar} = Object.create(globalThis);\n${helper}${lines.join("\n")}\n`;
}

/**
 * 递归收集绑定模式中的标识符（支持解构模式）。
 *
 * 只收集绑定名：默认值、计算键里的表达式由遍历当引用处理。
 */
function collectBindingNames(node: Node, names: Set<string>): void {
  switch (node.type) {
    case "Identifier": {
      names.add(String(field(node, "name")));
      break;
    }
    case "ObjectPattern": {
      const properties = field(node, "properties");
      if (Array.isArray(properties)) {
        for (const prop of properties) {
          const p = asNode(prop);
          if (!p) continue;
          if (p.type === "RestElement") {
            const arg = asNode(field(p, "argument"));
            if (arg) collectBindingNames(arg, names);
          } else {
            const value = asNode(field(p, "value"));
            if (value) collectBindingNames(value, names);
          }
        }
      }
      break;
    }
    case "ArrayPattern": {
      const elements = field(node, "elements");
      if (Array.isArray(elements)) {
        for (const el of elements) {
          if (!el) continue;
          const e = asNode(el);
          if (e) collectBindingNames(e, names);
        }
      }
      break;
    }
    case "AssignmentPattern": {
      const left = asNode(field(node, "left"));
      if (left) collectBindingNames(left, names);
      break;
    }
    // MemberExpression、Literal 等不是绑定目标，忽略
    default:
      break;
  }
}

/**
 * 产物层的宿主作用域树。
 *
 * 不是完整的 JS 作用域模型：只关心「目标位置能看到哪些宿主声明」，用于区分
 * 可桥接的模块顶层绑定与不可达的外层绑定。
 */
interface HostScope {
  readonly parent: HostScope | null;
  /** 函数作用域（`var` 提升目标）；模块作用域也算函数作用域。 */
  readonly isFunction: boolean;
  readonly names: Set<string>;
}

/** 一次遍历得到的宿主声明信息。 */
export interface HostScopeAnalysis {
  /** 模块顶层声明名。 */
  readonly topLevel: ReadonlySet<string>;
  /** 模块 `import` 的本地绑定名。 */
  readonly imported: ReadonlySet<string>;
  /** 整份源码里任意位置声明过的名字（含函数参数、块内声明）。 */
  readonly declared: ReadonlySet<string>;
  /**
   * 源码里引用到、但整份模块都没声明的名字（也就是最终落到全局的词法引用）。
   *
   * 产物在同一模块里注入的辅助变量会遮蔽同名的全局，所以命名时要一并避开。
   */
  readonly globalReferences: ReadonlySet<string>;
  /** 目标所在位置确实可见的宿主绑定（不含模块顶层）。 */
  visibleAt(target: Node): ReadonlySet<string>;
}

/** 从当前作用域向上找到最近的函数作用域。 */
function functionScopeOf(scope: HostScope): HostScope {
  let current = scope;
  while (!current.isFunction && current.parent !== null) {
    current = current.parent;
  }
  return current;
}

/**
 * 单次遍历整个 AST，同时算出：顶层声明、全部声明、每个目标位置可见的绑定。
 *
 * 合并成一次是因为三者需要同一套作用域信息：分别遍历时会各写一份「跳过位置
 * 字段」的递归，还容易对 `var` 提升、`for` 头部声明这类细节给出不一致的结论。
 * 名字先声明、后统一求并集，所以声明写在引用之后也能正确命中。
 */
export function analyzeHostScopes(
  ast: ProgramNode,
  targets: readonly Node[],
): HostScopeAnalysis {
  const moduleScope: HostScope = {
    parent: null,
    isFunction: true,
    names: new Set(),
  };
  const declared = new Set<string>();
  const imported = new Set<string>();
  const referenced = new Set<string>();
  const targetNodes = new Set<Node>(targets);
  const chainByTarget = new Map<Node, HostScope>();
  const visibleCache = new Map<HostScope, Set<string>>();

  const addPattern = (
    value: unknown,
    scope: HostScope,
    record?: Set<string>,
  ): void => {
    const node = asNode(value);
    if (!node) return;
    const names = new Set<string>();
    collectBindingNames(node, names);
    for (const name of names) {
      scope.names.add(name);
      declared.add(name);
      record?.add(name);
    }
  };

  const blockScope = (parent: HostScope): HostScope => ({
    parent,
    isFunction: false,
    names: new Set(),
  });

  const visitFunction = (node: FunctionLikeNode, scope: HostScope): void => {
    const inner: HostScope = {
      parent: scope,
      isFunction: true,
      names: new Set(),
    };
    if (node.type === "FunctionExpression")
      addPattern(field(node, "id"), inner);
    const params = field(node, "params");
    if (Array.isArray(params)) {
      for (const param of params) {
        addPattern(param, inner);
        // 参数默认值里可能有嵌套函数，它们的作用域在这层之内。
        const p = asNode(param);
        if (p) visitChildren(p, inner);
      }
    }
    const body = asNode(field(node, "body"));
    if (body) visit(body, inner);
  };

  const visitChildren = (node: Node, scope: HostScope): void => {
    for (const child of childNodes(node)) visit(child, scope);
  };

  const visit = (node: Node, scope: HostScope): void => {
    if (targetNodes.has(node)) chainByTarget.set(node, scope);
    switch (node.type) {
      case "FunctionDeclaration": {
        addPattern(field(node, "id"), scope);
        visitFunction(node as FunctionLikeNode, scope);
        return;
      }
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        visitFunction(node as FunctionLikeNode, scope);
        return;
      }
      case "VariableDeclaration": {
        // `var` 提升到最近的函数作用域；`let` / `const` 留在当前块。
        const isVar = String(field(node, "kind")) === "var";
        const owner = isVar ? functionScopeOf(scope) : scope;
        const declarations = field(node, "declarations");
        if (Array.isArray(declarations)) {
          for (const decl of declarations) {
            const d = asNode(decl);
            if (d) addPattern(field(d, "id"), owner);
          }
        }
        visitChildren(node, scope);
        return;
      }
      case "ImportDeclaration": {
        const specifiers = field(node, "specifiers");
        if (Array.isArray(specifiers)) {
          for (const spec of specifiers) {
            const s = asNode(spec);
            if (s) addPattern(field(s, "local"), scope, imported);
          }
        }
        return;
      }
      case "ClassDeclaration": {
        addPattern(field(node, "id"), scope);
        visitChildren(node, scope);
        return;
      }
      case "ClassExpression": {
        // 类名只在类体内可见。
        const inner = blockScope(scope);
        addPattern(field(node, "id"), inner);
        visitChildren(node, inner);
        return;
      }
      case "CatchClause": {
        const inner = blockScope(scope);
        addPattern(field(node, "param"), inner);
        const body = asNode(field(node, "body"));
        if (body) visit(body, inner);
        return;
      }
      case "BlockStatement": {
        visitChildren(node, blockScope(scope));
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        // 头部声明只属于循环自己的作用域，循环之后不可见。
        const head = asNode(
          field(node, node.type === "ForStatement" ? "init" : "left"),
        );
        const inner =
          head !== undefined && head.type === "VariableDeclaration"
            ? blockScope(scope)
            : scope;
        visitChildren(node, inner);
        return;
      }
      case "SwitchStatement": {
        // 所有 case 共用 switch 自己的块级作用域：`case 1: let x` 在 `case 2:`
        // 里也可见（分支穿透共享一个作用域），但 switch 之后不可见。
        visitChildren(node, blockScope(scope));
        return;
      }
      case "StaticBlock": {
        // 类静态块的 `var` 不会提升到外层函数，它有自己的 var 作用域。
        const inner: HostScope = {
          parent: scope,
          isFunction: true,
          names: new Set(),
        };
        visitChildren(node, inner);
        return;
      }
      case "Identifier": {
        // 绑定位置的标识符也会走到这里，但它的名字已经进了 declared，
        // 求 globalReferences 时会被差掉，所以不必单独记节点。
        referenced.add(String(field(node, "name")));
        return;
      }
      default:
        visitChildren(node, scope);
    }
  };

  const visibleFrom = (scope: HostScope | null): Set<string> => {
    // 模块作用域走 accessor 桥接，不算「不可达的宿主绑定」。
    if (scope === null || scope.parent === null) return new Set();
    const cached = visibleCache.get(scope);
    if (cached) return cached;
    const names = new Set(scope.names);
    for (const name of visibleFrom(scope.parent)) names.add(name);
    visibleCache.set(scope, names);
    return names;
  };

  visit(ast, moduleScope);

  // 先声明后引用都能命中：声明集合在这里才最终确定。
  const globalReferences = new Set<string>();
  for (const name of referenced) {
    if (!declared.has(name)) globalReferences.add(name);
  }

  return {
    topLevel: moduleScope.names,
    imported,
    declared,
    globalReferences,
    visibleAt(target: Node) {
      return visibleFrom(chainByTarget.get(target) ?? null);
    },
  };
}
