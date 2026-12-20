/**
 * 按 Opcode 并集生成精简运行时的构建期原型。
 *
 * 只在内存里替换 interpreter.ts 的源码（esbuild onLoad 插件），不改动源文件，
 * 也不接入默认产物：默认运行时仍为完整入口，测试与基准口径不受影响。
 *
 * 用法：
 *   node scripts/generate-runtime.mjs --opcodes=1,2,3,10 [--out=path]
 *   node scripts/generate-runtime.mjs --json=obfuscate-result.json [--out=path]
 *
 * `--json` 读取包含 `usedOpcodes` 数组（或对象）的文件，由 `obfuscate()` 的
 * `usedOpcodes` 结果序列化而来。
 */

import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const interpreterPath = join(
  root,
  "packages/core/src/runtime/vm/interpreter.ts",
);
const entryPath = join(root, "packages/core/src/runtime-entry.ts");

function parseArgs(argv) {
  const out = { opcodes: null, json: null, out: null };
  for (const arg of argv) {
    if (arg.startsWith("--opcodes=")) {
      out.opcodes = arg
        .slice("--opcodes=".length)
        .split(",")
        .map(Number)
        .filter(Number.isInteger);
    } else if (arg.startsWith("--json=")) {
      out.json = arg.slice("--json=".length);
    } else if (arg.startsWith("--out=")) {
      out.out = arg.slice("--out=".length);
    }
  }
  if (!out.opcodes && out.json) {
    const raw = JSON.parse(readFileSync(out.json, "utf8"));
    const value = raw.usedOpcodes ?? raw;
    out.opcodes = Array.isArray(value)
      ? value.map(Number)
      : Object.keys(value).map(Number);
  }
  if (!out.opcodes || out.opcodes.length === 0) {
    throw new Error(
      "需要 --opcodes=<数字列表> 或 --json=<含 usedOpcodes 的文件>",
    );
  }
  return out;
}

/**
 * 从解释器源码中剔除白名单外的 opcode 分支。
 *
 * 用 TypeScript AST 定位节点、用文本范围删除，避免重新打印整个文件带来的
 * 格式漂移；只处理两处 opcode 归属：主 `switch (op)` 的 case 与 OP_HANDLERS 赋值。
 */
function pruneInterpreter(source, allowed) {
  const sf = ts.createSourceFile(
    interpreterPath,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const ranges = [];

  const visit = (node) => {
    // OP_HANDLERS[n] = ...;
    if (
      ts.isExpressionStatement(node) &&
      ts.isBinaryExpression(node.expression) &&
      ts.isElementAccessExpression(node.expression.left) &&
      node.expression.left.expression.getText(sf) === "OP_HANDLERS"
    ) {
      const n = Number(node.expression.left.argumentExpression?.getText(sf));
      if (Number.isInteger(n) && !allowed.has(n)) {
        ranges.push([node.getStart(sf), node.getEnd()]);
      }
    }
    // 主分发 switch：`switch (op)`，只删它的数值 case。
    if (ts.isSwitchStatement(node) && node.expression.getText(sf) === "op") {
      for (const clause of node.caseBlock.clauses) {
        if (!ts.isCaseClause(clause)) continue;
        const n = Number(clause.expression.getText(sf));
        if (Number.isInteger(n) && !allowed.has(n)) {
          ranges.push([clause.getStart(sf), clause.getEnd()]);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // 从后往前删除，保持前面节点的偏移不变。
  ranges.sort((a, b) => b[0] - a[0]);
  let pruned = source;
  for (const [start, end] of ranges) {
    pruned = pruned.slice(0, start) + pruned.slice(end);
  }
  return { pruned, removed: ranges.length };
}

const args = parseArgs(process.argv.slice(2));
const allowed = new Set(args.opcodes);
const source = readFileSync(interpreterPath, "utf8");
const { pruned, removed } = pruneInterpreter(source, allowed);

const result = await build({
  entryPoints: [entryPath],
  bundle: true,
  format: "iife",
  globalName: "__bvRuntime",
  minify: true,
  write: false,
  logLevel: "silent",
  plugins: [
    {
      name: "minimal-interpreter",
      setup(builder) {
        builder.onLoad(
          { filter: /runtime[\\/]vm[\\/]interpreter\.ts$/ },
          () => ({
            contents: pruned,
            loader: "ts",
            resolveDir: dirname(interpreterPath),
          }),
        );
      },
    },
  ],
});

// 与 scripts/runtime-bundle.mjs 同一口径：iife 的导出对象只是内部锚点，
// 内嵌包装只认同作用域的 createRuntime。
const code =
  result.outputFiles[0].text.trimEnd() +
  "\nvar createRuntime=__bvRuntime.createRuntime;\n";
const outPath =
  args.out ?? join(root, "docs/.vitepress/theme/components/runtime-minimal.js");
writeFileSync(outPath, code, "utf8");
console.log(
  `opcodes=${allowed.size} removed=${removed} bytes=${Buffer.byteLength(code)} gzip=${(await import("node:zlib")).gzipSync(code).length}`,
);
console.log(`输出：${outPath}`);
