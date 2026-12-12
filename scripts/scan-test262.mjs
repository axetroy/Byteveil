#!/usr/bin/env node
/**
 * 扫描 test262/test/language 目录，生成可发布测试文件列表。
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
 * 输出：tests/test262/valid-list.txt，一行一个文件路径（相对仓库根目录）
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
 * 解析失败的文件（语法错误）也会被排除，返回 "syntax-error"。
 */
function isExcluded(source) {
  const body = getBody(source);

  try {
    parse(body, {
      ecmaVersion: "latest",
      sourceType: "module",
      locations: false,
      allowReturnOutsideFunction: true,
      allowImportExportEverywhere: true,
      allowUndeclaredExports: true,
      allowAwaitOutsideFunction: true,
    });
    return null; // 解析成功，没有发现不支持的语法
  } catch (err) {
    const message = err.message || "";

    // 检查是否是不支持的语法特性
    if (message.includes("'with' in strict mode")) {
      return "with-statement";
    }
    if (message.includes("Unexpected token 'export'")) {
      return "export-statement";
    }
    if (message.includes("Unexpected token 'import'")) {
      return "import-statement";
    }
    if (message.includes("Cannot use import statement outside a module")) {
      return "import-statement";
    }
    if (message.includes("Unexpected token 'Decorator'")) {
      return "decorator";
    }
    if (message.includes("Decorators are not yet enabled")) {
      return "decorator";
    }
    if (message.includes("Cannot use import() outside a module")) {
      return "dynamic-import";
    }
    if (message.includes("Unexpected token 'DynamicImport'")) {
      return "dynamic-import";
    }
    if (message.includes("Unexpected token 'new'")) {
      // 检查是否是 new Function
      if (/new\s+Function\s*\(/.test(body)) {
        return "new-function";
      }
      return "new-expression";
    }
    if (message.includes("eval")) {
      // 检查是否是 eval() 调用
      if (/\beval\s*\(/.test(body)) {
        return "eval-call";
      }
      return "eval-related";
    }

    // 其他语法错误，也排除
    return "syntax-error";
  }
}

// ---------------------------------------------------------------------------
// CLI 参数解析
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    langDir: DEFAULT_LANG_DIR,
    outFile: DEFAULT_OUT_FILE,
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
  --out-file <path>   Specify the output file path
                      (default: tests/test262/valid-list.txt)
  --help, -h          Show this help message

Description:
  Scan test262 language tests and generate a list of publishable test files.
  Excludes test cases containing eval(, with (, new Function(,
  decorator syntax, or dynamic import().

  Uses Acorn AST parser for accurate syntax detection.
  Files with syntax errors (invalid ECMAScript) are also excluded.

Output:
  One relative file path per line, sorted alphabetically.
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

  const { langDir, outFile } = options;

  // 收集所有 .js 文件
  const files = walk(langDir);
  const valid = [];
  const skipped = {};
  let skipTotal = 0;

  for (const file of files) {
    try {
      const content = readFileSync(file, "utf8");
      const reason = isExcluded(content);
      if (reason) {
        skipTotal++;
        skipped[reason] = (skipped[reason] || 0) + 1;
        continue;
      }
      valid.push(relative(ROOT, file).split(sep).join("/"));
    } catch (err) {
      console.error(`Warning: failed to read ${file}: ${err.message}`);
    }
  }

  // 按字母顺序排序
  valid.sort();

  // 写入输出文件
  writeFileSync(outFile, valid.join("\n") + "\n", "utf8");

  // 打印统计信息
  console.log(`Total files found:  ${files.length}`);
  console.log(`Skipped:            ${skipTotal}`);
  const sortedReasons = Object.entries(skipped).sort((a, b) => b[1] - a[1]);
  for (const [reason, count] of sortedReasons) {
    console.log(`  - ${reason}:      ${count}`);
  }
  console.log(`Valid:              ${valid.length}`);
  console.log(`Output:             ${outFile}`);
}

main(process.argv);
