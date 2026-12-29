#!/usr/bin/env node
/**
 * 扫描 test262/test/language 目录，生成可发布测试文件列表和排除列表。
 *
 * 使用 Acorn AST 解析，精确检测以下语法特征，包含者将被排除到 invalid-list：
 * - 任何对标识符 eval 的引用（直接 / 间接调用、当值传递、同名声明等，
 *   只排除属性名 obj.eval 这类非引用位置）
 * - with ( 语句（WithStatement）
 * - 调用 / 构造 Function 构造器（callee 或 tag 为标识符 Function），
 *   与编译期拒绝的动态代码范围一致
 * - 装饰器语法（Decorator，尚未进入 ECMAScript 标准）
 * - 动态 import()（ImportExpression，当前 runner 未注入 __bv_import_fn）
 * - frontmatter 标记 top-level-await 特性的模块用例，以及模块用例里顶层直接
 *   使用 await / await using 的文件（Byteveil 不支持顶层 await）
 *
 * 例外：frontmatter 声明 negative: phase: parse/early, type: SyntaxError 的
 * 用例本来就应当被解析期拒绝，直接纳入 valid-list 由 runner 的
 * expectsParseError 分支校验（它们即使含 eval / with / 语法错误也需要执行）。
 *
 * 其余 Acorn 解析失败的文件被排除到 syntax-error-list（真实语法错误用例，或
 * 前端尚未支持的装饰器 / module 语法）。
 *
 * 用法：
 *   node scripts/scan-test262.mjs
 *   node scripts/scan-test262.mjs --help
 *
 * 输出：
 *   tests/test262/valid-list.txt         - 可发布测试文件列表（一行一个，相对仓库根目录）
 *   tests/test262/invalid-list.txt       - 排除文件列表（每行：相对路径<TAB>排除原因）
 *   tests/test262/syntax-error-list.txt  - 语法错误文件列表（每行：相对路径<TAB>错误信息）
 */

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, join, relative, sep } from "node:path";
import { parse } from "../packages/core/node_modules/acorn/dist/acorn.js";

const ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_LANG_DIR = join(ROOT, "test262", "test", "language");
const DEFAULT_OUT_FILE = join(ROOT, "tests", "test262", "valid-list.txt");
const DEFAULT_INVALID_FILE = join(ROOT, "tests", "test262", "invalid-list.txt");
const DEFAULT_SYNTAX_ERROR_FILE = join(
  ROOT,
  "tests",
  "test262",
  "syntax-error-list.txt",
);

// ---------------------------------------------------------------------------
// 正则表达式
// ---------------------------------------------------------------------------

/**
 * with 语句：匹配语句位置的 with (，避免误伤 obj.with() 属性访问
 * 匹配：行首、分号、左右大括号、换行符后的 with (
 */
const WITH_RE = /(^|[;{}]|\n)\s*with\s*\(/;

/**
 * 动态 import() 表达式
 */
const DYNAMIC_IMPORT_RE = /import\s*\(/;

/**
 * 读取 Test262 frontmatter 的 negative 块，与 worker.mjs 的 parseNegative 对齐。
 */
function parseNegative(source) {
  const block = /negative:\s*\n((?:[ \t]+.*\n?)+)/.exec(source);
  if (!block) return null;
  const type = /type:\s*(\w+)/.exec(block[1])?.[1];
  if (!type) return null;
  const phase = /phase:\s*(\w+)/.exec(block[1])?.[1] ?? "runtime";
  return { type, phase };
}

/**
 * 负向解析 / 早期错误用例：求值不应发生，只需前端以 SyntaxError 拒绝即可。
 */
function isNegativeSyntaxError(source) {
  const negative = parseNegative(source);
  return (
    negative !== null &&
    negative.type === "SyntaxError" &&
    (negative.phase === "parse" || negative.phase === "early")
  );
}

/**
 * AST 中是否存在装饰器节点。不能用 `@\w+` 正则：字符串、注释或正则字面量里
 * 出现的 `@word` 会被误判（历史上有 5 个用例因此被误排除）。
 */
function hasDecorator(node) {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(hasDecorator);
  if (node.type === "Decorator") return true;
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (hasDecorator(node[key])) return true;
  }
  return false;
}

/**
 * frontmatter 的 features 列表中的 top-level-await 标记。
 * Test262 要求使用该特性标记的用例必须声明，所以按标记排除即可覆盖所有顶层 await 用例，
 * 包括散落在 class / object 等目录下的 procedurally generated 用例。
 */
const TOP_LEVEL_AWAIT_FEATURE_RE =
  /features\s*:\s*\[[^\]]*\btop-level-await\b[^\]]*\]/i;

/** frontmatter 声明为模块用例（module 标记）。 */
const MODULE_FLAG_RE = /flags\s*:\s*\[[^\]]*\bmodule\b[^\]]*\]/i;

/** 函数边界：进入这些节点后，内部 await 已属于函数体，不是顶层 await。 */
const FUNCTION_NODE_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

/**
 * 是否引用了标识符 eval。
 *
 * 按 AST 判断而不是正则：`(0,eval)(...)`、`eval?.(...)`、`var e = eval`
 * 这些形式都算引用，必须排除；`other.eval` 这种读取 eval 函数的成员访问
 * 同样排除（它可能是间接 eval 的来源）。对象字面量的 `{ eval: 1 }` 键
 * 只是在定义同名属性，不算引用。
 */
function hasEvalReference(node, parent, key) {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    return node.some((child) => hasEvalReference(child, parent, key));
  }
  if (typeof node.type === "string") {
    if (node.type === "Identifier" && node.name === "eval") {
      const isPropertyName =
        (parent?.type === "Property" || parent?.type === "MethodDefinition") &&
        key === "key" &&
        !parent.computed &&
        parent.shorthand !== true;
      if (!isPropertyName) return true;
    }
  }
  for (const childKey of Object.keys(node)) {
    if (childKey === "type" || childKey === "start" || childKey === "end")
      continue;
    if (hasEvalReference(node[childKey], node, childKey)) return true;
  }
  return false;
}

/**
 * 是否调用 / 构造内建 Function 构造器。
 *
 * 与编译期规则一致：只有作为调用 / 构造 / 标签模板目标时才生成动态代码，
 * `Function.prototype`、`fn instanceof Function` 这类只读引用不受影响。
 */
function hasFunctionConstructorCall(node, parent, key) {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    return node.some((child) => hasFunctionConstructorCall(child, parent, key));
  }
  if (typeof node.type === "string") {
    if (node.type === "Identifier" && node.name === "Function") {
      const isCallTarget =
        parent !== undefined &&
        ((parent.type === "CallExpression" && key === "callee") ||
          (parent.type === "NewExpression" && key === "callee") ||
          (parent.type === "TaggedTemplateExpression" && key === "tag"));
      if (isCallTarget) return true;
    }
  }
  for (const childKey of Object.keys(node)) {
    if (childKey === "type" || childKey === "start" || childKey === "end")
      continue;
    if (hasFunctionConstructorCall(node[childKey], node, childKey)) return true;
  }
  return false;
}

/**
 * 静态规则判不出来、但确定与「动态代码不支持」冲突的用例（相对 test/language）。
 *
 * 典型是运行期从函数对象上取构造器再调用（`(function(){}).constructor(...)`）：
 * 源码里只有值位置的 Function 引用，编译期不会拒绝，但运行期守卫会拦截，
 * 差分比对必然不成立。
 */
const EXTRA_INVALID = new Map([
  ["comments/hashbang/function-constructor.js", "dynamic-code-indirect"],
]);

/**
 * 是否含顶层 await（含 `await using` 声明 / for-of 头部）。
 *
 * 只在函数边界之外查找：函数体内的 await 与模块顶层无关。`await using`
 * 在 AST 里表现为 kind 为 "await using" 的 VariableDeclaration。
 */
function hasTopLevelAwait(node) {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(hasTopLevelAwait);
  if (typeof node.type === "string") {
    if (FUNCTION_NODE_TYPES.has(node.type)) return false;
    if (node.type === "AwaitExpression") return true;
    if (node.type === "VariableDeclaration" && node.kind === "await using")
      return true;
  }
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (hasTopLevelAwait(node[key])) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

/**
 * 递归遍历目录，收集所有 .js 文件
 */
function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    // *_FIXTURE.js 是 test262 的辅助模块片段（常含 import / 顶层 await），
    // 规范里不参与计分；收进列表只会制造永远失败的死用例。
    else if (entry.name.endsWith(".js") && !entry.name.endsWith("_FIXTURE.js"))
      out.push(p);
  }
  return out;
}

/**
 * 提取 Test262 用例的正文（去除 frontmatter 注释块）
 */
function getBody(source) {
  const start = source.indexOf("/*---");
  if (start < 0) return source;
  const end = source.indexOf("---*/", start + 4);
  if (end < 0) return source;
  return source.slice(end + 5);
}

/**
 * 分类单个文件。
 *
 * 返回值：
 * - { kind: "valid" }
 * - { kind: "invalid", reason: string }
 * - { kind: "syntax-error", message: string }
 */
function classify(source) {
  // 负向解析 / 早期错误用例故意包含非法语法或不支持的动态代码名字，
  // 但不会真正求值，交给 runner 的 expectsParseError 分支验证前端拒绝即可。
  if (isNegativeSyntaxError(source)) return { kind: "valid" };

  const body = getBody(source);

  // 先检查不支持的语法特征（不受解析成功与否影响）
  if (TOP_LEVEL_AWAIT_FEATURE_RE.test(source))
    return { kind: "invalid", reason: "top-level-await" };
  if (WITH_RE.test(body)) return { kind: "invalid", reason: "with-statement" };
  if (DYNAMIC_IMPORT_RE.test(body))
    return { kind: "invalid", reason: "dynamic-import" };

  try {
    const ast = parse(body, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowHashBang: true,
    });
    if (hasDecorator(ast)) return { kind: "invalid", reason: "decorator" };
    // 有些模块用例没在 frontmatter 里标 top-level-await，却在顶层直接使用了
    // await（典型是 `for (await using x of ...)`）。模块标记 + 顶层 await
    // 同样没法在不支持顶层 await 的前提下运行，一并排除。
    if (MODULE_FLAG_RE.test(source) && hasTopLevelAwait(ast))
      return { kind: "invalid", reason: "top-level-await" };
    if (hasEvalReference(ast, null, ""))
      return { kind: "invalid", reason: "eval-call" };
    if (hasFunctionConstructorCall(ast, null, ""))
      return { kind: "invalid", reason: "function-constructor" };
    return { kind: "valid" };
  } catch (err) {
    // 解析失败（语法错误）—— 文件本身包含语法错误，不是有效测试用例
    return {
      kind: "syntax-error",
      message: (err && err.message) || String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// CLI 参数解析
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    langDir: DEFAULT_LANG_DIR,
    outFile: DEFAULT_OUT_FILE,
    invalidFile: DEFAULT_INVALID_FILE,
    syntaxErrorFile: DEFAULT_SYNTAX_ERROR_FILE,
    help: false,
  };

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--lang-dir":
        options.langDir = argv[++i];
        break;
      case "--out-file":
        options.outFile = argv[++i];
        break;
      case "--invalid-file":
        options.invalidFile = argv[++i];
        break;
      case "--syntax-error-file":
        options.syntaxErrorFile = argv[++i];
        break;
      default:
        console.error(`Unknown argument: ${arg}`);
        process.exit(1);
    }
  }
  return options;
}

function printHelp() {
  console.log(`
Usage: node scripts/scan-test262.mjs [options]

Options:
  --lang-dir <path>          Specify the test262 language directory
                             (default: test262/test/language)
  --out-file <path>          Specify the output file path for valid list
                             (default: tests/test262/valid-list.txt)
  --invalid-file <path>      Specify the output file path for invalid list
                             (default: tests/test262/invalid-list.txt)
  --syntax-error-file <path> Specify the output file path for syntax error list
                             (default: tests/test262/syntax-error-list.txt)
  --help, -h                 Show this help message

Description:
  Scan test262 language tests and generate three lists:
  - valid: publishable test files
  - invalid: files containing unsupported syntax (eval/Function constructor/with/decorator/dynamic import/top-level-await)
  - syntax-error: files with actual syntax errors (not valid ECMAScript)

Note: Test262 negative parse/early SyntaxError cases are kept in the valid list
so the runner can verify the frontend rejects them.

Output format:
  valid list:       one relative path per line
  invalid list:     <relative_path>\\t<reason>
  syntax-error list: <relative_path>\\t<error_message>
`);
}

// ---------------------------------------------------------------------------
// 主逻辑
// ---------------------------------------------------------------------------

function main(argv) {
  const options = parseArgs(argv);

  if (options.help) {
    printHelp();
    process.exit(0);
  }

  const { langDir, outFile, invalidFile, syntaxErrorFile } = options;

  // 收集所有 .js 文件
  const files = walk(langDir);
  const valid = [];
  const invalid = [];
  const syntaxErrors = [];
  const skipped = {};
  let skipTotal = 0;

  for (const file of files) {
    try {
      const content = readFileSync(file, "utf8");
      const result = classify(content);
      const relPath = relative(ROOT, file).split(sep).join("/");
      const extraReason = EXTRA_INVALID.get(
        relative(langDir, file).split(sep).join("/"),
      );

      if (extraReason !== undefined) {
        skipTotal++;
        skipped[extraReason] = (skipped[extraReason] || 0) + 1;
        invalid.push({ path: relPath, reason: extraReason });
      } else if (result.kind === "invalid") {
        skipTotal++;
        skipped[result.reason] = (skipped[result.reason] || 0) + 1;
        invalid.push({ path: relPath, reason: result.reason });
      } else if (result.kind === "syntax-error") {
        skipTotal++;
        skipped["syntax-error"] = (skipped["syntax-error"] || 0) + 1;
        syntaxErrors.push({
          path: relPath,
          message: result.message.replace(/\s+/g, " ").slice(0, 200),
        });
      } else {
        valid.push(relPath);
      }
    } catch (err) {
      console.error(`Warning: failed to read ${file}: ${err.message}`);
    }
  }

  // 按字母顺序排序
  valid.sort();
  invalid.sort((a, b) => a.path.localeCompare(b.path));
  syntaxErrors.sort((a, b) => a.path.localeCompare(b.path));

  // 写入有效文件列表
  writeFileSync(outFile, valid.join("\n") + "\n", "utf8");

  // 写入无效文件列表
  writeFileSync(
    invalidFile,
    invalid.map((item) => `${item.path}\t${item.reason}`).join("\n") + "\n",
    "utf8",
  );

  // 写入语法错误文件列表
  writeFileSync(
    syntaxErrorFile,
    syntaxErrors.map((item) => `${item.path}\t${item.message}`).join("\n") +
      "\n",
    "utf8",
  );

  // 打印统计信息
  console.log(`Total files found:  ${files.length}`);
  console.log(`Skipped:            ${skipTotal}`);
  const sortedReasons = Object.entries(skipped).sort((a, b) => b[1] - a[1]);
  for (const [reason, count] of sortedReasons) {
    console.log(`  - ${reason}:      ${count}`);
  }
  console.log(`Valid:              ${valid.length}`);
  console.log(`Invalid:            ${invalid.length}`);
  console.log(`Syntax errors:      ${syntaxErrors.length}`);
  console.log(`Valid output:       ${outFile}`);
  console.log(`Invalid output:     ${invalidFile}`);
  console.log(`SyntaxErr output:   ${syntaxErrorFile}`);
}

main(process.argv);
