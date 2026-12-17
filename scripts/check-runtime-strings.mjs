#!/usr/bin/env node
/**
 * 守住「ISA 语义层不进运行时」这条边界，并保证文档站内嵌运行时是最新的 min 产物。
 *
 * 背景：整个指令集元数据（每条指令的 name / 操作数形状 / 特性归属）约 34 KB。
 * 运行时只需要「这条指令多长、跳转目标在哪」，用一张 199 字节的布局表就够；
 * 名字、标签这些给人读的字符串一旦被拖进运行时包，就是纯浪费（而且它们会被
 * 打包进网页里直接可读）。
 *
 * 本脚本用与 `bundle-runtime.mjs` **同一份构建口径**（`runtime-bundle.mjs`）打包，
 * 然后断言：
 * 1. `bytecode/isa.ts`（语义层）不在打包图里；
 * 2. 产物里不出现任何 opcode 名字的字符串形态；
 * 3. 产物里不出现历史遗留的操作数形状标签（`slots2-const-target-short` 之类）；
 * 4. 产物确实是 min 形态（没有逐行注释 / 空行，行数极少）；
 * 5. 工作区里的 `runtime-inline.js`（若已生成）与此处的产物逐字节一致，防止
 *    文档站带着过期运行时上线；
 * 6. 同批生成的 `runtime-inline.json`（体积事实）也必须与当前产物一致——它是
 *    Playground「体积分解」的数字来源，过期了比没有更糟。
 *
 * 用法：`node scripts/check-runtime-strings.mjs`（也在 `pnpm test` 里跑）
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import {
  INLINE_PATH,
  INLINE_STATS_PATH,
  ROOT,
  buildInlineRuntime,
  runtimeStats,
  serializeRuntimeStats,
} from "./runtime-bundle.mjs";

const ISA = join(ROOT, "packages/core/src/bytecode/isa.ts");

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

const { source, inputs, bytes } = await buildInlineRuntime();
const failures = [];

const semanticLayer = inputs.filter((p) => p.endsWith("bytecode/isa.ts"));
if (semanticLayer.length > 0) {
  failures.push(
    `ISA 语义层被拖进运行时包：${semanticLayer.join(", ")}\n` +
      "    运行时只允许引用 opcodes.ts（数值层），需要用名字请留在编译器 / 工具侧。",
  );
}

const leaked = names.filter(
  (name) => source.includes(`"${name}"`) || source.includes(`'${name}'`),
);
if (leaked.length > 0) {
  failures.push(
    `运行时包里出现了 opcode 名字字符串：${leaked.slice(0, 8).join(", ")}${
      leaked.length > 8 ? ` 等 ${leaked.length} 个` : ""
    }`,
  );
}

const legacy = LEGACY_TAGS.filter((tag) => source.includes(tag));
if (legacy.length > 0) {
  failures.push(`运行时包里出现了旧的操作数形状标签：${legacy.join(", ")}`);
}

// 未压缩产物是 6000+ 行、每行带模块 banner 注释；min 后只有两三行。
// 行数一多就说明有人把 minify 关了，或者把原始源码写了回来。
const lines = source.split("\n").filter((line) => line !== "");
if (lines.length > 4) {
  failures.push(
    `内嵌运行时看起来不是 min 产物（${lines.length} 行非空）：` +
      "请勿把未压缩源码写进 runtime-inline.js，构建口径见 scripts/runtime-bundle.mjs。",
  );
}

// 已生成的产物必须与当前源码一致，否则文档站会带着过期运行时上线。
let stale = false;
try {
  const onDisk = readFileSync(INLINE_PATH, "utf8");
  stale = onDisk !== source;
} catch {
  // 未生成就跳过：这个文件由 `pnpm run bundle:runtime` 产出。
}
if (stale) {
  failures.push(
    "docs/.vitepress/theme/components/runtime-inline.js 与当前源码不一致：" +
      "运行 `pnpm run bundle:runtime` 重新生成。",
  );
}

// 体积事实与产物同批落盘：JS 在、JSON 不在或不等，都说明文档站会显示过期数字。
const stats = runtimeStats(source);
if (existsSync(INLINE_PATH)) {
  const expectedStats = serializeRuntimeStats(stats);
  let onDiskStats = "";
  try {
    onDiskStats = readFileSync(INLINE_STATS_PATH, "utf8");
  } catch {
    // 下面统一按「不一致」处理。
  }
  if (onDiskStats !== expectedStats) {
    failures.push(
      "docs/.vitepress/theme/components/runtime-inline.json 缺失或与当前产物不一致：" +
        "运行 `pnpm run bundle:runtime` 重新生成。",
    );
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error("[RUNTIME] " + failure);
  process.exit(1);
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
console.log(
  `运行时边界成立：打包 ${inputs.length} 个模块，无 opcode 名字 / 形状标签，` +
    `min 产物 ${bytes} 字节（gzip ${stats.gzipBytes}）`,
);
// 内嵌运行时是 gitignore 掉的生成物：干净检出时可能不存在（上面的陈旧校验
// 已妥善处理缺失），成功日志不能因为 stat 一个不存在的文件而让整个校验失败。
if (existsSync(INLINE_PATH)) {
  console.log(
    `  docs 内嵌运行时：${kb(statSync(INLINE_PATH).size)}（gzip ${kb(
      gzipSync(readFileSync(INLINE_PATH)).length,
    )}）`,
  );
}
