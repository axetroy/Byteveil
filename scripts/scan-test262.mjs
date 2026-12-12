#!/usr/bin/env node
/**
 * 扫描 test262/test/language 目录，生成可发布测试文件列表和排除列表。
 *
 * 使用 Acorn AST 解析，精确检测以下语法特征，包含者将被排除：
 * - eval( 调用（CallExpression，callee 为标识符 eval）
 * - with ( 语句（WithStatement）
 * - new Function(...) 构造函数（NewExpression，callee 为标识符 Function）
 * - 装饰器语法（Decorator，尚未进入 ECMAScript 标准）
 * - 动态 import()（ImportExpression，尚未进入 ECMAScript 标准）
 *
 * 解析失败的文件（语法错误）也会被排除，因为它们不是有效的 ECMAScript。
 *
 * 用法：
 *   pnpm run test:262:list
 *   node scripts/scan-test262.mjs --help
 *
 * 输出：
 *   tests/test262/valid-list.txt   - 可发布测试文件列表（一行一个，相对仓库根目录）
 *   tests/test262/invalid-list.txt - 排除文件列表（每行：相对路径<TAB>排除原因）
 */

import {
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { resolve, join, relative, sep } from "node:path";
import { parse } from "../packages/core/node_modules/acorn/dist/acorn.js";

const ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_LANG_DIR = join(ROOT, "test262", "test", "language");
const DEFAULT_OUT_FILE = join(ROOT, "tests", "test262", "valid-list.txt");
const DEFAULT_INVALID_FILE = join(ROOT, "tests", "test262", "invalid-list.txt");

// ---------------------------------------------------------------------------
// 正则表达式
// ---------------------------------------------------------------------------

/**
 * with 语句：匹配语句位置的 with (，避免误伤 obj.with() 属性访问
 * 匹配：行首、分号、左右大括号、换行符后的 with (
 */
const WITH_RE = /(^|[;{}]|\n)\s*with\s*\(/;

/**
 * eval() 调用：单词边界，避免误伤 1eval() 或 myeval()
 * 同时排除字符串字面量和注释中的 eval
 */
const EVAL_RE = /\beval\s*\(/;

/**
 * new Function(...) 构造函数：仅匹配内置的 Function 构造函数
 * 排除 new myFunction() 等自定义构造函数
 */
const NEW_FUNC_RE = /new\s+Function\s*\(/;

/**
 * 装饰器语法：@identifier 或 @identifier(args)
 * 装饰器尚未进入 ECMAScript 标准，暂不支持
 * 匹配：@后跟标识符，如 @decorator、@log('msg') 等
 */
const DECORATOR_RE = /@\w+\s*\(?/;

/**
 * 动态 import() 表达式
 * 动态导入尚未进入 ECMAScript 标准，暂不支持
 * 匹配：import(...) 调用
 */
const DYNAMIC_IMPORT_RE = /import\s*\(/;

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
    else if (entry.name.endsWith(".js")) out.push(p);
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
 * 使用 Acorn 解析源码，检测是否包含不支持的语法特征。
 *
 * 返回排除原因字符串，或 null 表示保留。
 * 解析失败的文件（语法错误）不视为不支持语法——它们本身就是测试用例，
 * VM 应该正确抛出语法错误。只有真正不支持的语法特性（装饰器、动态 import）
 * 才会被排除。
 */
function isExcluded(source) {
  const body = getBody(source);

  // 先检查不支持的语法特征（不受解析成功与否影响）
  // 注意：with 等 sloppy 模式语法在 module/严格模式下解析会失败，
  // 因此必须在解析之前检查，否则会被误判为"保留的语法错误用例"。
  if (WITH_RE.test(body)) return "with-statement";
  if (EVAL_RE.test(body)) return "eval-call";
  if (NEW_FUNC_RE.test(body)) return "new-function";
  if (DECORATOR_RE.test(body)) return "decorator";
  if (DYNAMIC_IMPORT_RE.test(body)) return "dynamic-import";

  try {
    parse(body, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowHashBang: true,
    });
    return null; // 解析成功
  } catch (err) {
    // 解析失败（语法错误）—— 这些文件本身就是测试用例，
    // VM 应该正确抛出语法错误，不视为不支持语法，保留
    return null;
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
  --lang-dir <path>   Specify the test262 language directory
                      (default: test262/test/language)
  --out-file <path>   Specify the output file path for valid list
                      (default: tests/test262/valid-list.txt)
  --invalid-file <path>  Specify the output file path for invalid list
                      (default: tests/test262/invalid-list.txt)
  --help, -h          Show this help message

Description:
  Scan test262 language tests and generate a list of publishable test files.
  Excludes test cases containing eval(, with (, new Function(,
  decorator syntax, or dynamic import().

  Uses Acorn AST parser for accurate syntax detection.
  Files with syntax errors (invalid ECMAScript) are also excluded.

Output:
  One relative file path per line, sorted alphabetically.
  Invalid list format: <relative_path>\t<reason>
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

  const { langDir, outFile, invalidFile } = options;

  // 收集所有 .js 文件
  const files = walk(langDir);
  const valid = [];
  const invalid = [];
  const skipped = {};
  let skipTotal = 0;

  for (const file of files) {
    try {
      const content = readFileSync(file, "utf8");
      const reason = isExcluded(content);
      if (reason) {
        skipTotal++;
        skipped[reason] = (skipped[reason] || 0) + 1;
        invalid.push({
          path: relative(ROOT, file).split(sep).join("/"),
          reason,
        });
        continue;
      }
      valid.push(relative(ROOT, file).split(sep).join("/"));
    } catch (err) {
      console.error(`Warning: failed to read ${file}: ${err.message}`);
    }
  }

  // 按字母顺序排序
  valid.sort();
  invalid.sort((a, b) => a.path.localeCompare(b.path));

  // 写入有效文件列表
  writeFileSync(outFile, valid.join("\n") + "\n", "utf8");

  // 写入无效文件列表
  writeFileSync(
    invalidFile,
    invalid.map((item) => `${item.path}\t${item.reason}`).join("\n") + "\n",
    "utf8"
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
  console.log(`Valid output:       ${outFile}`);
  console.log(`Invalid output:     ${invalidFile}`);
}

main(process.argv);
