#!/usr/bin/env node
/**
 * 校验解释器分发表的完整性：内联 switch 与 OP_HANDLERS 表必须互不相交。
 *
 * 内联 switch 先于 default 分支生效，因此同一个 opcode 若同时出现在两处，
 * 表里的处理器永远不会执行。历史上这里积累过 21 个这样的死条目，清理后
 * 用本脚本守护，避免后续新增 opcode 时再次重复登记。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const FILE = resolve("packages/core/src/runtime/vm/interpreter.ts");
const src = readFileSync(FILE, "utf8").replace(/\r\n/g, "\n");

/** 内联 switch 中的 case 编号（文件中 case 只按 opcode 值分支）。 */
const inlined = new Set(
  [...src.matchAll(/^\s+case (\d+):/gm)].map((m) => Number(m[1])),
);

/** OP_HANDLERS 表登记的 opcode。 */
const registered = new Set(
  [...src.matchAll(/^OP_HANDLERS\[(\d+)\]/gm)].map((m) => Number(m[1])),
);

const dead = [...inlined]
  .filter((op) => registered.has(op))
  .sort((a, b) => a - b);

if (dead.length > 0) {
  console.error(
    "[DEAD-HANDLER] 以下 opcode 同时内联在主循环并登记在 OP_HANDLERS 中：",
  );
  console.error("  " + dead.join(", "));
  console.error("  这些表项永远不会被执行，请从 OP_HANDLERS 中删除。");
  process.exit(1);
}

console.log(
  `分发不变量成立：内联 ${inlined.size} 个 opcode，表驱动 ${registered.size} 个，交集为空`,
);
