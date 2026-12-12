#!/usr/bin/env node
/**
 * 扫描 test262/test/language 目录，生成可发布测试文件列表。
 *
 * 排除规则（仅检查 frontmatter 之后的正文）：
 * - 包含 eval( 调用（不包括字符串/注释中的 eval）
 * - 包含 with ( 语句（语句位置，避免误伤 obj.with() 属性访问）
 * - 包含 new Function( 构造函数调用（仅匹配内置的 Function，不包括自定义函数）
 * - 包含装饰器语法 @identifier（装饰器尚未进入 ECMAScript 标准，暂不支持）
 *
 * 用法：
 *   pnpm run test:262:list
 *   node scripts/scan-test262.mjs --help
 *
 * 输出：tests/test262/valid-list.txt，一行一个文件路径（相对仓库根目录）
 */

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, join, relative, sep } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_LANG_DIR = join(ROOT, "test262", "test", "language");
const DEFAULT_OUT_FILE = join(ROOT, "tests", "test262", "valid-list.txt");

// ---------------------------------------------------------------------------
// 正则表达式
// ---------------------------------------------------------------------------

/**
 * with 语句：匹配语句位置的 with (，避免误伤 obj.with() 属性访问
 * 匹配：行首、分号、右大括号、换行符后的 with (
 */
const WITH_RE = /(^|[;}\n])\s*with\s*\(/;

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
 * 注释正则：用于屏蔽注释中的 eval/with/new Function
 */
const COMMENT_RE = /\/\*[\s\S]*?\*\/|\/\/[^\n]*\n/g;

/**
 * 字符串字面量正则：单引号、双引号、反引号
 */
const STRING_RE = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g;

/**
 * 移除注释和字符串后，剩余代码用于真正的语法检测
 */
function stripCommentsAndStrings(source) {
  return source.replace(COMMENT_RE, "").replace(STRING_RE, '""');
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
    else if (entry.name.endsWith(".js")) out.push(p);
  }
  return out;
}

/**
 * 提取 Test262 用例的正文（去除 frontmatter 的注释块）
 */
function getBody(source) {
  const start = source.indexOf("/*---");
  if (start < 0) return source;
  const end = source.indexOf("---*/", start + 4);
  if (end < 0) return source;
  return source.slice(end + 5);
}

/**
 * 判断文件是否应被排除
 * 返回排除原因字符串，或 null 表示保留
 */
function isExcluded(source) {
  const body = getBody(source);
  const code = stripCommentsAndStrings(body);

  if (WITH_RE.test(code)) return "with-statement";
  if (EVAL_RE.test(code)) return "eval-call";
  if (NEW_FUNC_RE.test(code)) return "new-function";
  if (DECORATOR_RE.test(code)) return "decorator";
  return null;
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
  Excludes test cases containing eval(, with (, or new Function(.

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
  if (skipped["with-statement"]) {
    console.log(`  - with-statement: ${skipped["with-statement"]}`);
  }
  if (skipped["eval-call"]) {
    console.log(`  - eval-call:      ${skipped["eval-call"]}`);
  }
  if (skipped["new-function"]) {
    console.log(`  - new-function:   ${skipped["new-function"]}`);
  }
  if (skipped["decorator"]) {
    console.log(`  - decorator:      ${skipped["decorator"]}`);
  }
  console.log(`Valid:              ${valid.length}`);
  console.log(`Output:             ${outFile}`);
}

main(process.argv);
