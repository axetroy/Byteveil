/**
 * 宿主模块顶层绑定的不透明标识符重命名（混淆模式）。
 *
 * 桥接键名与回调标识符即便做了异或或 Unicode 转义，仍是原始名字的可逆表示；
 * 静态扫描或 AI 阅读源码即可还原。这里在混淆开启时把模块顶层可安全改名的
 * 绑定整体改写为随机不透明标识符，并同步所有引用与导入/导出契约：
 * - 导出声明的对外名字通过 `export { 不透明名 as 原名 }` 保留；
 * - 具名导入的导入名通过 `import { 原名 as 不透明名 }` 保留。
 *
 * 作用域判定完全交给 `analysis/module-scope` 的作用域树，这里只负责根据绑定
 * 元信息筛选“可安全改名”的绑定并把编辑落到源码上。函数/类声明、解构声明、
 * 命名求值会影响 `.name` 的初始化器不参与改名，避免改变可观察语义。
 */

import { AcornParserAdapter } from "../frontend/parser/acorn-adapter.js";
import {
  asNode,
  field,
  type Node,
  type ProgramNode,
} from "../frontend/parser/ast-types.js";
import { walk } from "../frontend/ast/visitor.js";
import {
  applyEdits,
  type SourceEdit,
} from "../backend/output/source-patcher.js";
import {
  analyzeModuleScope,
  type Binding,
  type ExportVariableStatement,
  type ModuleScopeAnalysis,
} from "../analysis/module-scope.js";
import { opaqueIdentifier } from "./naming.js";

export interface MangleOptions {
  readonly sourceType?: "module" | "script";
  readonly ecmaVersion?: "latest" | number;
  readonly seed: number;
  /**
   * 只重命名这些模块顶层绑定；省略时重命名所有可安全改名的顶层绑定。
   * 单函数虚拟化只传候选函数实际引用的绑定名，避免改动无关的全局变量。
   */
  readonly bindings?: ReadonlySet<string>;
  /**
   * 复用调用方已经解析并分析过的 AST。probe 阶段和改名针对的是同一份源码，
   * 重新 parse 与分析纯属重复劳动；仅在调用方持有同源 AST 时传入。
   */
  readonly parsed?: {
    readonly ast: ProgramNode;
    readonly analysis: ModuleScopeAnalysis;
  };
}

/** 初始化器是否可能让绑定名参与命名求值（从而影响函数/类的 `.name`）。 */
function safeInitializer(node: Node | undefined): boolean {
  if (!node) return true;
  if (node.type === "ArrowFunctionExpression") return false;
  if (node.type === "FunctionExpression" || node.type === "ClassExpression") {
    return asNode(field(node, "id")) !== undefined;
  }
  return true;
}

/** 收集绑定模式里的所有绑定名，用于导出子句重建。 */
function collectPatternNames(node: Node | undefined, out: string[]): void {
  if (!node) return;
  switch (node.type) {
    case "Identifier": {
      const name = field(node, "name");
      if (typeof name === "string") out.push(name);
      return;
    }
    case "ObjectPattern": {
      const props = field(node, "properties");
      if (!Array.isArray(props)) return;
      for (const item of props) {
        const prop = asNode(item);
        if (!prop) continue;
        if (prop.type === "RestElement") {
          collectPatternNames(asNode(field(prop, "argument")), out);
        } else {
          collectPatternNames(asNode(field(prop, "value")), out);
        }
      }
      return;
    }
    case "ArrayPattern": {
      const elements = field(node, "elements");
      if (!Array.isArray(elements)) return;
      for (const item of elements) {
        collectPatternNames(asNode(item), out);
      }
      return;
    }
    case "AssignmentPattern": {
      collectPatternNames(asNode(field(node, "left")), out);
      return;
    }
    case "RestElement": {
      collectPatternNames(asNode(field(node, "argument")), out);
      return;
    }
    default:
      return;
  }
}

/** 已经是种子生成的不透明名，不再重复改名。 */
const OPAQUE_IDENTIFIER = /^_\$[0-9a-z_]+$/;

/** 判断绑定是否满足安全重命名条件。 */
function eligibleBinding(binding: Binding): boolean {
  const declarations = binding.declarations;
  if (declarations.length === 0) return false;
  const firstKind = declarations[0]!.kind;
  if (firstKind === "import") {
    return declarations.every((decl) => decl.kind === "import");
  }
  if (firstKind === "function") {
    // 函数声明也能改名：node 就是名字标识符，替换后是普通 ASCII 的不透明名，
    // 宿主桥接不再需要 \uXXXX 转义。带 export 前缀的声明跳过，避免改掉导出契约；
    // 改名器会为其余声明补回 `.name`（Function.prototype.name 是可观察语义）。
    return declarations.every(
      (decl) =>
        decl.kind === "function" &&
        decl.declarationNode !== undefined &&
        !decl.hasExportPrefix,
    );
  }
  if (firstKind !== "var" && firstKind !== "let" && firstKind !== "const") {
    return false;
  }
  return declarations.every((decl) => {
    if (decl.kind !== firstKind) return false;
    const info = decl.variable;
    if (!info || !info.simple) return false;
    // 模块作用域里的 `var` 即使写在顶层块内也会提升到模块作用域，同样可安全改名；
    // 顶层块内的 let/const 属于块绑定，不会出现在模块根作用域。
    if (firstKind !== "var" && !info.topLevel) return false;
    return safeInitializer(asNode(field(info.declarator, "init")));
  });
}

/**
 * 把模块顶层可安全重命名的绑定替换为不透明标识符。
 */
export function mangleModuleBindings(
  source: string,
  options: MangleOptions,
): string {
  const ast =
    options.parsed?.ast ??
    new AcornParserAdapter().parse(source, {
      sourceType: options.sourceType ?? "module",
      ecmaVersion: options.ecmaVersion ?? "latest",
      preserveComments: false,
    }).ast;
  const analysis = options.parsed?.analysis ?? analyzeModuleScope(ast);

  // 改名后直接 `eval("原始名")` 会解析不到对应绑定；模块里出现 eval 引用时
  // 保守地整体跳过改名，保证运行时语义不变。
  const hasEvalReference = analysis.scopes.some((scope) =>
    scope.references.some((ref) => ref.name === "eval"),
  );
  if (hasEvalReference) return source;

  const usedNames = new Set<string>();
  walk(ast, (node) => {
    if (node.type === "Identifier" || node.type === "PrivateIdentifier") {
      const name = field(node, "name");
      if (typeof name === "string") usedNames.add(name);
    }
  });

  const renameMap = new Map<string, string>();
  const only = options.bindings;
  let index = 0;
  for (const [name, binding] of analysis.root.bindings) {
    if (only && !only.has(name)) continue;
    if (OPAQUE_IDENTIFIER.test(name)) continue;
    if (!eligibleBinding(binding)) continue;
    let candidate = opaqueIdentifier(options.seed, index++);
    let suffix = 0;
    while (usedNames.has(candidate)) {
      candidate = `${opaqueIdentifier(options.seed, index++)}_${suffix++}`;
    }
    usedNames.add(candidate);
    renameMap.set(name, candidate);
  }
  if (renameMap.size === 0) return source;

  const edits: SourceEdit[] = [];

  // 声明位置与引用位置：按绑定统一改写，内层同名遮蔽引用挂在内层绑定上，不会命中。
  for (const [name, binding] of analysis.root.bindings) {
    const mangled = renameMap.get(name);
    if (!mangled) continue;

    for (const decl of binding.declarations) {
      const importInfo = decl.importInfo;
      if (importInfo) {
        const importedText = source.slice(
          importInfo.imported.start,
          importInfo.imported.end,
        );
        if (importInfo.shorthand) {
          edits.push({
            start: importInfo.specifier.start,
            end: importInfo.specifier.end,
            replacement: `${importedText} as ${mangled}`,
          });
        } else {
          edits.push({
            start: decl.node.start,
            end: decl.node.end,
            replacement: mangled,
          });
        }
      } else {
        edits.push({
          start: decl.node.start,
          end: decl.node.end,
          replacement: mangled,
        });
      }
      // 函数声明改名后 `.name` 会跟着变成不透明名，而 `Function.prototype.name`
      // 是可观察语义；在声明末尾补一条恢复，导出别名拿到的仍是原名。
      if (decl.kind === "function" && decl.declarationNode) {
        const original = source.slice(decl.node.start, decl.node.end);
        edits.push({
          start: decl.declarationNode.end,
          end: decl.declarationNode.end,
          replacement: `\nObject.defineProperty(${mangled}, "name", { value: ${JSON.stringify(original)}, configurable: true });`,
        });
      }
    }

    for (const ref of binding.references) {
      if (ref.exportSpecifier) {
        const exportedText = source.slice(
          ref.exportSpecifier.exported.start,
          ref.exportSpecifier.exported.end,
        );
        if (ref.exportSpecifier.shorthand) {
          edits.push({
            start: ref.exportSpecifier.specifier.start,
            end: ref.exportSpecifier.specifier.end,
            replacement: `${mangled} as ${exportedText}`,
          });
        } else {
          edits.push({
            start: ref.node.start,
            end: ref.node.end,
            replacement: mangled,
          });
        }
        continue;
      }
      const key = ref.shorthandKey;
      edits.push({
        start: ref.node.start,
        end: ref.node.end,
        replacement:
          key === undefined
            ? mangled
            : // 对象字面量里的 `__proto__:` 会设置原型而不是定义自有属性，
              // 必须用计算键才能保持简写属性的原始语义。
              key === "__proto__"
              ? `["__proto__"]: ${mangled}`
              : `${key}: ${mangled}`,
      });
    }
  }

  // `export const x = ...`：去掉导出前缀，在语句后补 `export { 不透明 as 原名 }`。
  for (const entry of analysis.exportVariableStatements) {
    const names: string[] = [];
    const declarations = field(entry.declaration, "declarations");
    if (Array.isArray(declarations)) {
      for (const item of declarations) {
        const decl = asNode(item);
        if (!decl) continue;
        collectPatternNames(asNode(field(decl, "id")), names);
      }
    }
    if (!names.some((name) => renameMap.has(name))) continue;
    addExportDeclarationRewrite(edits, entry, names, renameMap);
  }

  return applyEdits(source, edits);
}

function addExportDeclarationRewrite(
  edits: SourceEdit[],
  entry: ExportVariableStatement,
  names: readonly string[],
  renameMap: ReadonlyMap<string, string>,
): void {
  const declaration = entry.declaration;
  const specifiers = names.map((name) => {
    const mangled = renameMap.get(name);
    return mangled ? `${mangled} as ${name}` : name;
  });
  edits.push({
    start: entry.statement.start,
    end: declaration.start,
    replacement: "",
  });
  edits.push({
    start: entry.statement.end,
    end: entry.statement.end,
    replacement: `\nexport { ${specifiers.join(", ")} };`,
  });
}
