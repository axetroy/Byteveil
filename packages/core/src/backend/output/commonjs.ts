/**
 * 把 ESM 顶层 import / export 声明转成 CommonJS 等价代码。
 *
 * 只在 `format: "commonjs"` 时对最终产物调用：编译器内部仍按模块解析源码，
 * 到输出阶段再把剩余的 `import` / `export` 换成 `require` / `exports`，
 * 这样 mangle 与 moduleBody 生成的导出契约都能保持原样。
 *
 * 导出使用 getter 保持活绑定；导入按值解构（CommonJS 互操作限制）。
 */

import { AcornParserAdapter } from "../../frontend/parser/acorn-adapter.js";
import { asNode, field, type Node } from "../../frontend/parser/ast-types.js";
import { applyEdits, type SourceEdit } from "./source-patcher.js";

/** 取标识符名；字符串字面量导出名不是标识符时返回 null。 */
function identifierName(node: Node | undefined): string | null {
  if (!node || node.type !== "Identifier") return null;
  const name = field(node, "name");
  return typeof name === "string" ? name : null;
}

/** 属性访问文本：合法标识符用点号，其余用方括号字符串。 */
function memberAccess(objectText: string, name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
    ? `${objectText}.${name}`
    : `${objectText}[${JSON.stringify(name)}]`;
}

/** 解构绑定名：`{ a, b as c }` 里的对象属性写法。 */
function propertyKeyText(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

/** 收集绑定模式里的全部标识符名（支持解构）。 */
function bindingNames(node: Node | undefined, names: string[]): void {
  if (!node) return;
  switch (node.type) {
    case "Identifier": {
      const name = identifierName(node);
      if (name !== null) names.push(name);
      break;
    }
    case "ObjectPattern": {
      const properties = field(node, "properties");
      if (!Array.isArray(properties)) break;
      for (const item of properties) {
        const prop = asNode(item);
        if (!prop) continue;
        if (prop.type === "RestElement") {
          bindingNames(asNode(field(prop, "argument")), names);
        } else {
          bindingNames(asNode(field(prop, "value")), names);
        }
      }
      break;
    }
    case "ArrayPattern": {
      const elements = field(node, "elements");
      if (!Array.isArray(elements)) break;
      for (const item of elements) {
        bindingNames(asNode(item), names);
      }
      break;
    }
    case "AssignmentPattern":
      bindingNames(asNode(field(node, "left")), names);
      break;
    case "RestElement":
      bindingNames(asNode(field(node, "argument")), names);
      break;
    default:
      break;
  }
}

/** 生成导出的活绑定 getter。 */
function exportGetter(exportedName: string, valueText: string): string {
  return (
    `Object.defineProperty(exports, ${JSON.stringify(exportedName)}, ` +
    `{ enumerable: true, get: function () { return ${valueText}; } });`
  );
}

/** 默认导入的互操作取值：`__esModule` 模块取 `.default`，普通 CJS 取模块本身。 */
function defaultImportValue(moduleText: string): string {
  return `((m) => (m && m.__esModule ? m.default : m))(${moduleText})`;
}

function convertImport(
  node: Node,
  source: string,
  freshName: () => string,
): string {
  const specifierNode = asNode(field(node, "source"));
  const specifier = specifierNode
    ? source.slice(specifierNode.start, specifierNode.end)
    : '""';
  const rawSpecifiers = field(node, "specifiers");
  const specifiers = Array.isArray(rawSpecifiers)
    ? rawSpecifiers.map((item) => asNode(item)).filter((s): s is Node => !!s)
    : [];

  if (specifiers.length === 0) return `require(${specifier});`;

  const named: string[] = [];
  let defaultName: string | null = null;
  let namespaceName: string | null = null;
  for (const spec of specifiers) {
    const local = identifierName(asNode(field(spec, "local")));
    if (local === null) continue;
    if (spec.type === "ImportDefaultSpecifier") {
      defaultName = local;
    } else if (spec.type === "ImportNamespaceSpecifier") {
      namespaceName = local;
    } else if (spec.type === "ImportSpecifier") {
      const importedNode = asNode(field(spec, "imported"));
      const imported = importedNode
        ? (identifierName(importedNode) ??
          source.slice(importedNode.start, importedNode.end))
        : local;
      named.push(
        imported === local
          ? imported
          : `${propertyKeyText(imported)}: ${local}`,
      );
    }
  }

  // 只有命名导入时直接解构，不额外引入临时变量。
  if (defaultName === null && namespaceName === null) {
    return `const { ${named.join(", ")} } = require(${specifier});`;
  }

  const moduleVar = freshName();
  const lines = [`const ${moduleVar} = require(${specifier});`];
  if (namespaceName !== null) {
    lines.push(`const ${namespaceName} = ${moduleVar};`);
  }
  if (defaultName !== null) {
    lines.push(`const ${defaultName} = ${defaultImportValue(moduleVar)};`);
  }
  if (named.length > 0) {
    lines.push(`const { ${named.join(", ")} } = ${moduleVar};`);
  }
  return lines.join("\n");
}

function convertExportNamed(node: Node, source: string): string {
  const declaration = asNode(field(node, "declaration"));
  if (declaration) {
    const names: string[] = [];
    if (declaration.type === "VariableDeclaration") {
      const declarators = field(declaration, "declarations");
      if (Array.isArray(declarators)) {
        for (const item of declarators) {
          const declarator = asNode(item);
          if (declarator) {
            bindingNames(asNode(field(declarator, "id")), names);
          }
        }
      }
    } else {
      const name = identifierName(asNode(field(declaration, "id")));
      if (name !== null) names.push(name);
    }
    const declText = source.slice(declaration.start, declaration.end);
    return [declText, ...names.map((name) => exportGetter(name, name))].join(
      "\n",
    );
  }

  const rawSpecifiers = field(node, "specifiers");
  const specifiers = Array.isArray(rawSpecifiers)
    ? rawSpecifiers.map((item) => asNode(item)).filter((s): s is Node => !!s)
    : [];
  const sourceNode = asNode(field(node, "source"));
  const sourceText = sourceNode
    ? source.slice(sourceNode.start, sourceNode.end)
    : null;

  return specifiers
    .map((spec) => {
      const localNode = asNode(field(spec, "local"));
      const exportedNode = asNode(field(spec, "exported"));
      if (!localNode || !exportedNode) return "";
      const exported =
        identifierName(exportedNode) ??
        (JSON.parse(
          source.slice(exportedNode.start, exportedNode.end),
        ) as string);
      if (sourceText !== null) {
        const imported =
          identifierName(localNode) ??
          (JSON.parse(source.slice(localNode.start, localNode.end)) as string);
        const value =
          imported === "default"
            ? defaultImportValue(`require(${sourceText})`)
            : memberAccess(`require(${sourceText})`, imported);
        return exportGetter(exported, value);
      }
      const local = identifierName(localNode);
      if (local === null) return "";
      return exportGetter(exported, local);
    })
    .filter((line) => line !== "")
    .join("\n");
}

function convertExportDefault(node: Node, source: string): string {
  const declaration = asNode(field(node, "declaration"));
  if (!declaration) return "";
  if (
    (declaration.type === "FunctionDeclaration" ||
      declaration.type === "ClassDeclaration") &&
    identifierName(asNode(field(declaration, "id"))) !== null
  ) {
    const name = identifierName(asNode(field(declaration, "id")))!;
    return `${source.slice(declaration.start, declaration.end)}\nexports.default = ${name};`;
  }
  const name = identifierName(declaration);
  if (name !== null) return `exports.default = ${name};`;
  return `exports.default = (${source.slice(declaration.start, declaration.end)});`;
}

function convertExportAll(node: Node, source: string): string {
  const sourceNode = asNode(field(node, "source"));
  const specifier = sourceNode
    ? source.slice(sourceNode.start, sourceNode.end)
    : '""';
  const exportedNode = asNode(field(node, "exported"));
  if (exportedNode) {
    const exported =
      identifierName(exportedNode) ??
      (JSON.parse(
        source.slice(exportedNode.start, exportedNode.end),
      ) as string);
    return exportGetter(exported, `require(${specifier})`);
  }
  return (
    `(function (m) { Object.keys(m).forEach(function (k) { ` +
    `if (k === "default" || k === "__esModule" || Object.prototype.hasOwnProperty.call(exports, k)) return; ` +
    `Object.defineProperty(exports, k, { enumerable: true, get: function () { return m[k]; } }); ` +
    `}); })(require(${specifier}));`
  );
}

/**
 * 把产物中的顶层 ESM 声明转成 CommonJS。
 *
 * 没有 `import` / `export` 时直接返回原文，不额外解析。
 * 存在导出时在文件末尾写入 `__esModule` 标记，供默认导入互操作识别。
 */
export function convertEsmToCommonJs(
  source: string,
  ecmaVersion?: number | "latest",
): string {
  if (!/^[ \t]*(?:import|export)\b/m.test(source)) return source;

  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: "module",
    ecmaVersion: ecmaVersion ?? "latest",
    preserveComments: false,
  });

  const used = new Set<string>();
  for (const match of source.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
    used.add(match[0]);
  }
  let freshIndex = 0;
  const freshName = (): string => {
    let name = "__bv_cjs";
    while (used.has(name)) {
      freshIndex += 1;
      name = `__bv_cjs${freshIndex}`;
    }
    used.add(name);
    return name;
  };

  const edits: SourceEdit[] = [];
  let hasExport = false;
  for (const raw of ast.body) {
    const stmt = asNode(raw);
    if (!stmt) continue;
    let replacement: string | null = null;
    if (stmt.type === "ImportDeclaration") {
      replacement = convertImport(stmt, source, freshName);
    } else if (stmt.type === "ExportNamedDeclaration") {
      replacement = convertExportNamed(stmt, source);
      hasExport = true;
    } else if (stmt.type === "ExportDefaultDeclaration") {
      replacement = convertExportDefault(stmt, source);
      hasExport = true;
    } else if (stmt.type === "ExportAllDeclaration") {
      replacement = convertExportAll(stmt, source);
      hasExport = true;
    }
    if (replacement !== null) {
      edits.push({ start: stmt.start, end: stmt.end, replacement });
    }
  }

  if (hasExport) {
    edits.push({
      start: source.length,
      end: source.length,
      replacement:
        '\nObject.defineProperty(exports, "__esModule", { value: true });\n',
    });
  }
  return applyEdits(source, edits);
}
