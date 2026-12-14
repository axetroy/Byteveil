#!/usr/bin/env node
/**
 * 守住「ISA 语义层不进运行时」这条边界。
 *
 * 背景：整个指令集元数据（每条指令的 name / 操作数形状 / 特性归属）约 34 KB。
 * 运行时只需要「这条指令多长、跳转目标在哪」，用一张 199 字节的布局表就够；
 * 名字、标签这些给人读的字符串一旦被拖进运行时包，就是纯浪费（而且它们会被
 * 打包进网页里直接可读）。
 *
 * 本脚本打包运行时入口，然后断言：
 * 1. `backend/bytecode/isa.ts`（语义层）不在打包图里；
 * 2. 产物里不出现任何 opcode 名字的字符串形态；
 * 3. 产物里不出现历史遗留的操作数形状标签（`slots2-const-target-short` 之类）。
 *
 * 用法：`node scripts/check-runtime-strings.mjs`
 */
import esbuild from "esbuild";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const ENTRY = join(ROOT, "packages/core/src/runtime-entry.ts");
const ISA = join(ROOT, "packages/core/src/backend/bytecode/isa.ts");

/** ISA 语义层里 `OP` 表的全部名字。 */
const names = [
  ...readFileSync(ISA, "utf8").matchAll(/^ {2}([A-Z][A-Z0-9_]*): \d+,$/gm),
]
  .map((m) => m[1])
  .filter((name) => name !== "OP");
if (names.length === 0) {
  console.error("[RUNTIME] 未能从 isa.ts 解析出 opcode 名字，脚本需要更新。");
  process.exit(1);
}

/** 旧版操作数形状标签：分层后应彻底消失（出现即说明有代码回退到字符串判定）。 */
const LEGACY_TAGS = [
  "slots2-const-target-short",
  "slots2-const-target",
  "slots2-target-short",
  "slots2-target",
  "depth-index",
  "target-short",
];

const result = await esbuild.build({
  entryPoints: [ENTRY],
  bundle: true,
  format: "esm",
  write: false,
  metafile: true,
  resolveExtensions: [".ts", ".js", ".mjs"],
  logLevel: "silent",
});

const bundled = result.outputFiles[0].text;
const inputs = Object.keys(result.metafile.inputs).map((p) =>
  p.replace(/\\/g, "/"),
);
const bytes = Buffer.byteLength(bundled, "utf8");

const failures = [];

const semanticLayer = inputs.filter((p) => p.endsWith("bytecode/isa.ts"));
if (semanticLayer.length > 0) {
  failures.push(
    `ISA 语义层被拖进运行时包：${semanticLayer.join(", ")}\n` +
      "    运行时只允许引用 opcodes.ts（数值层），需要用名字请留在编译器 / 工具侧。",
  );
}

const leaked = names.filter(
  (name) => bundled.includes(`"${name}"`) || bundled.includes(`'${name}'`),
);
if (leaked.length > 0) {
  failures.push(
    `运行时包里出现了 opcode 名字字符串：${leaked.slice(0, 8).join(", ")}${
      leaked.length > 8 ? ` 等 ${leaked.length} 个` : ""
    }`,
  );
}

const legacy = LEGACY_TAGS.filter((tag) => bundled.includes(tag));
if (legacy.length > 0) {
  failures.push(`运行时包里出现了旧的操作数形状标签：${legacy.join(", ")}`);
}

if (failures.length > 0) {
  for (const failure of failures) console.error("[RUNTIME] " + failure);
  process.exit(1);
}

console.log(
  `运行时边界成立：打包 ${inputs.length} 个模块，无 opcode 名字 / 形状标签，` +
    `产物 ${bytes} 字节（其中非代码字符串为 0 条指令元数据）`,
);

// 顺带报告文档站内嵌脚本的体积，便于观察体积回归（不参与判定）。
const inline = join(ROOT, "docs/.vitepress/theme/components/runtime-inline.js");
try {
  const inlineBytes = statSync(inline).size;
  console.log(`  docs 内嵌运行时：${inlineBytes} 字节`);
} catch {
  // 未生成就跳过：这个文件由 `pnpm run bundle:runtime` 产出。
}
