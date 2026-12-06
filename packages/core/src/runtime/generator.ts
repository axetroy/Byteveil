/**
 * VM Runtime 生成器。
 *
 * 唯一的自包含运行时源码位于 ./runtime-source.ts（真实函数 + toString 物化）。
 * 本模块负责按需生成“运行时 + 实例”源码：Opcode 随机化改写、Runtime 裁剪与压缩。
 */

import { transformSync } from "esbuild";

import type { OpcodeMap } from "../bytecode/opcode-map.js";
import { RUNTIME_SOURCE } from "./runtime-source.js";

export { RUNTIME_SOURCE };

/** 把模板中的逻辑 `case N:` 替换为物理编号（启用 Opcode 随机化）。 */
function applyOpcodeMap(source: string, map: OpcodeMap): string {
  return source.replace(/case (\d+):/g, (match, n: string) => {
    const physical = map.logicalToPhysical[Number(n)];
    return physical === undefined ? match : `case ${physical}:`;
  });
}

/** 用 `case N: break;` 替换未使用的 case 块（Runtime Feature 裁剪）。 */
function trimRuntimeCases(source: string, used: Set<number>): string {
  const marker = "switch (op) {";
  const start = source.indexOf(marker);
  if (start < 0) return source;
  const regionStart = start + marker.length;

  // 花括号配对，定位 switch 的结束。
  let depth = 1;
  let i = regionStart;
  for (; i < source.length && depth > 0; i++) {
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
  }
  const regionEnd = i - 1; // 指向 switch 的闭合 }
  const region = source.slice(regionStart, regionEnd);

  const caseRe = /case (\d+):/g;
  const cases: { n: number; start: number; label: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = caseRe.exec(region))) {
    cases.push({ n: Number(m[1]), start: m.index, label: m[0] });
  }
  const defaultIdx = region.indexOf("default:");

  let out = "";
  for (let k = 0; k < cases.length; k++) {
    const c = cases[k]!;
    const segEnd =
      k + 1 < cases.length
        ? cases[k + 1]!.start
        : defaultIdx >= 0
          ? defaultIdx
          : region.length;
    const segment = region.slice(c.start, segEnd);
    out += used.has(c.n) ? segment : `${c.label} break; `;
  }
  if (defaultIdx >= 0) out += region.slice(defaultIdx);

  return source.slice(0, regionStart) + out + source.slice(regionEnd);
}

/** 把字节数组编码为 `new Uint8Array([...])` 字面量（分块避免超大行）。 */
export function toUint8ArrayLiteral(bytes: Uint8Array): string {
  const chunk = 0x1000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(bytes.subarray(i, i + chunk).join(","));
  }
  return `new Uint8Array([${parts.join(",")}])`;
}

/** 生成“运行时 + 实例”源码：字节码以 Uint8Array 字面量嵌入并按需压缩。 */
export function generateRuntime(
  bytecode: Uint8Array,
  globalsInit = "",
  map?: OpcodeMap,
  usedOpcodes?: Set<number>,
  minify = true,
): string {
  let source = RUNTIME_SOURCE;
  if (usedOpcodes) source = trimRuntimeCases(source, usedOpcodes);
  if (map) source = applyOpcodeMap(source, map);
  if (minify) source = minifySource(source);

  const prelude = `var __bv_bytes=${toUint8ArrayLiteral(bytecode)};`;
  return `${source}\n${globalsInit}\n${prelude}\nvar __byteveil=ByteveilRuntime.create(__bv_bytes,typeof __bv_globals!=="undefined"?__bv_globals:undefined,typeof __bv_import_meta!=="undefined"?__bv_import_meta:undefined,typeof __bv_import_fn!=="undefined"?__bv_import_fn:undefined);\n`;
}

/** 用 esbuild 压缩运行时源码（仅去空白 / 混淆局部名，不改变语义）。 */
function minifySource(source: string): string {
  return transformSync(source, {
    minify: true,
    target: "es2022",
    legalComments: "none",
  }).code;
}
