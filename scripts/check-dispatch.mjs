#!/usr/bin/env node
/**
 * 校验解释器分发表与逻辑指令集的一致性。
 *
 * 关注的漂移有四种，历史上都真实发生过：
 * 1) 同一个 opcode 既内联在主循环、又登记在 OP_HANDLERS：内联 case 先命中，
 *    表项永远不执行（清理过 21 个）。
 * 2) 新增 opcode 忘了登记处理器：只有真正跑到该指令才会在运行期抛 invalid
 *    opcode，测试覆盖不到的路径会漏。
 * 3) 内联 case 的编号写错：指令落进 default 分支，绕开为它写的内联实现
 *    （语义仍对，热路径性能悄悄回落）。
 * 4) 指令表标注的特性归属与处理器实际所在位置不一致：按需裁剪运行时时会
 *    裁掉仍在使用的处理器，或把核心指令算进可选特性。
 *
 * 编号本身是字节码格式契约，由 `isa-format` 的编号快照守护；这里只校验结构。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const INTERPRETER = resolve("packages/core/src/runtime/vm/interpreter.ts");
const ISA = resolve("packages/core/src/backend/bytecode/isa.ts");
const FEATURES_DIR = resolve("packages/core/src/runtime/vm/features");

const interpreter = readFileSync(INTERPRETER, "utf8").replace(/\r\n/g, "\n");
const isa = readFileSync(ISA, "utf8").replace(/\r\n/g, "\n");

/** `OP` 表：编号 → 名称。 */
const nameOf = new Map();
for (const match of isa.matchAll(/^ {2}([A-Z][A-Z0-9_]*): (\d+),$/gm)) {
  nameOf.set(Number(match[2]), match[1]);
}
if (nameOf.size === 0) {
  console.error("[ISA] 未能从 isa.ts 解析出任何 opcode，脚本需要更新。");
  process.exit(1);
}

/** `OPCODE_INFO`：名称 → 处理器归属（`owner: "classes"`，未标注为核心）。 */
const ownerOf = new Map();
{
  const lines = isa.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = /^ {2}\[OP\.([A-Z0-9_]+)\]: \{/.exec(lines[i]);
    if (!match) continue;
    let block = lines[i];
    // 条目末尾可能带行尾注释：单行条目在同一行闭合，多行条目累积到闭合行。
    if (!/\},?\s*(\/\/.*)?$/.test(lines[i])) {
      let j = i + 1;
      for (; j < lines.length; j++) {
        block += "\n" + lines[j];
        if (/^\s*\},?\s*(\/\/.*)?$/.test(lines[j])) break;
      }
      i = j;
    }
    const owner = /owner: "([a-z]+)"/.exec(block);
    ownerOf.set(match[1], owner ? owner[1] : "core");
  }
}

/** 内联 switch 中的 case 编号（主循环里的缩进固定为 8 空格）。 */
const inlined = new Map();
for (const match of interpreter.matchAll(/^ {8}case (\d+):/gm)) {
  const op = Number(match[1]);
  inlined.set(op, nameOf.get(op) ?? "UNKNOWN");
}

/** 解释器 OP_HANDLERS 表登记的 opcode。 */
const coreHandlers = new Set(
  [...interpreter.matchAll(/^OP_HANDLERS\[(\d+)\]/gm)].map((m) => Number(m[1])),
);

/** 可选特性处理器表登记的 opcode（features 目录下的对象字面量键）。 */
const featureHandlers = new Map();
const walk = (dir) => {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      walk(path);
      continue;
    }
    if (!path.endsWith(".ts")) continue;
    const source = readFileSync(path, "utf8").replace(/\r\n/g, "\n");
    for (const match of source.matchAll(/^ {2,6}(\d+): \(ctx\)/gm)) {
      featureHandlers.set(
        Number(match[1]),
        path.replace(FEATURES_DIR, "").replace(/\\/g, "/"),
      );
    }
  }
};
walk(FEATURES_DIR);

const failures = [];
const label = (op) => `${op} ${nameOf.get(op) ?? "UNKNOWN"}`;

const dead = [...inlined.keys()].filter((op) => coreHandlers.has(op));
if (dead.length > 0) {
  failures.push(
    "以下 opcode 同时内联在主循环并登记在 OP_HANDLERS 中（表项不会执行）：\n    " +
      dead
        .sort((a, b) => a - b)
        .map(label)
        .join(", "),
  );
}

const unknown = [...inlined.keys()].filter((op) => !nameOf.has(op));
if (unknown.length > 0) {
  failures.push(
    `内联 switch 引用了不存在的 opcode 编号：${unknown.join(", ")}（isa.ts 里没有对应条目）`,
  );
}

const doubleHandled = [...featureHandlers.keys()].filter(
  (op) => coreHandlers.has(op) || inlined.has(op),
);
if (doubleHandled.length > 0) {
  failures.push(
    "以下 opcode 在核心解释器与特性处理器里各有一份实现：\n    " +
      doubleHandled
        .sort((a, b) => a - b)
        .map(label)
        .join(", "),
  );
}

const missing = [];
const misplaced = [];
for (const [op, name] of nameOf) {
  const owner = ownerOf.get(name);
  if (owner === undefined) {
    failures.push(`OPCODE_INFO 缺少 [OP.${name}] 条目`);
    continue;
  }
  const inCore = inlined.has(op) || coreHandlers.has(op);
  const inFeature = featureHandlers.has(op);
  if (!inCore && !inFeature) missing.push(op);
  else if (owner === "core" && inFeature) misplaced.push(op);
  else if (owner !== "core" && inCore) misplaced.push(op);
  else if (owner !== "core" && inFeature) {
    // 特性处理器必须落在对应特性目录下，否则按需裁剪时会被组装错。
    const path = featureHandlers.get(op) ?? "";
    if (!path.startsWith(`/${owner}/`)) misplaced.push(op);
  }
}
if (missing.length > 0) {
  failures.push(
    "以下 opcode 没有任何处理器（既没内联，也没登记在 OP_HANDLERS / 特性处理器）：\n    " +
      missing
        .sort((a, b) => a - b)
        .map(label)
        .join(", "),
  );
}
if (misplaced.length > 0) {
  failures.push(
    "以下 opcode 的处理器位置与指令表标注的特性归属不一致：\n    " +
      misplaced
        .sort((a, b) => a - b)
        .map(
          (op) =>
            `${label(op)}（标注 ${ownerOf.get(nameOf.get(op))}，实现于 ${featureHandlers.get(op) ?? "核心解释器"}）`,
        )
        .join(", "),
  );
}

if (failures.length > 0) {
  for (const failure of failures) console.error("[DISPATCH] " + failure);
  process.exit(1);
}

console.log(
  `分发不变量成立：逻辑指令 ${nameOf.size} 个，内联 ${inlined.size} 个，` +
    `核心表驱动 ${coreHandlers.size} 个，特性处理器 ${featureHandlers.size} 个，` +
    `位置与特性归属一致`,
);
