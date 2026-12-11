#!/usr/bin/env node
/**
 * 扫描 test262/test/language 目录，生成可发布测试文件列表。
 *
 * 排除规则（仅检查 frontmatter 之后的正文）：
 * - 包含 eval( 调用
 * - 包含 with ( 语句（语句位置，避免误伤 obj.with() 属性访问）
 * - 包含 new Function( 构造函数调用
 *
 * 输出：test262/valid-list.txt，一行一个文件路径（相对仓库根目录）
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { resolve, join, relative, sep } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const LANG_DIR = join(ROOT, "test262", "test", "language");
const OUT_FILE = join(ROOT, "test262-valid-list.txt");

// with 语句：匹配语句位置，避免误伤 obj.with() 属性访问
const WITH_RE = /(^|[;}\n])\s*with\s*\(/;
// eval() 调用：单词边界，避免误伤 1eval() 等
const EVAL_RE = /\beval\s*\(/;
// new Function(...) 构造函数
const NEW_FUNC_RE = /new\s+Function\s*\(/;

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.name.endsWith(".js")) out.push(p);
  }
  return out;
}

function getBody(source) {
  const start = source.indexOf("/*---");
  if (start < 0) return source;
  const end = source.indexOf("---*/", start + 4);
  if (end < 0) return source;
  return source.slice(end + 5);
}

function isExcluded(source) {
  const body = getBody(source);
  if (WITH_RE.test(body)) return "with-statement";
  if (EVAL_RE.test(body)) return "eval-call";
  if (NEW_FUNC_RE.test(body)) return "new-function";
  return null;
}

const files = walk(LANG_DIR);
const valid = [];
const skipped = {};
let skipTotal = 0;

for (const file of files) {
  const content = readFileSync(file, "utf8");
  const reason = isExcluded(content);
  if (reason) {
    skipTotal++;
    skipped[reason] = (skipped[reason] || 0) + 1;
    continue;
  }
  valid.push(relative(ROOT, file).split(sep).join("/"));
}

valid.sort();
writeFileSync(OUT_FILE, valid.join("\n") + "\n", "utf8");

console.log(`Total files found:  ${files.length}`);
console.log(`Skipped:            ${skipTotal}`);
console.log(`  - with-statement: ${skipped["with-statement"] || 0}`);
console.log(`  - eval-call:      ${skipped["eval-call"] || 0}`);
console.log(`  - new-function:   ${skipped["new-function"] || 0}`);
console.log(`Valid:              ${valid.length}`);
console.log(`Output:             ${OUT_FILE}`);
