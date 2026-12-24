/**
 * 寄存器模块的内存表示、JSON 序列化与反序列化。
 *
 * 这里使用带标签的 JSON 文本优先保证往返可逆与可读；产物走 `codec.ts` 的
 * v18 紧凑二进制容器。
 */

export type RegConstant =
  undefined | null | boolean | number | bigint | string | RegExp;

export interface RegFunctionEntry {
  readonly name?: string;
  readonly paramCount: number;
  /** 函数 length：首个默认 / rest 形参之前的形参个数（与 paramCount 可能不同）。 */
  readonly length?: number;
  readonly registerCount: number;
  readonly slotCount: number;
  readonly code: Uint8Array;
  /** 函数标志：1 async / 2 strict / 4 generator / 8 arrow / 16 derived / 32 nfe / 64 mappedArguments / 128 hasNestedFunction。 */
  readonly flags: number;
}

export interface RegExceptionEntry {
  readonly functionId: number;
  readonly start: number;
  readonly end: number;
  readonly handler: number;
  readonly kind: "catch" | "finally";
  /** 异常值写入的边界寄存器。 */
  readonly handlerReg: number;
}

export interface RegModule {
  readonly constants: readonly RegConstant[];
  readonly functions: readonly RegFunctionEntry[];
  readonly exceptions?: readonly RegExceptionEntry[];
}

const MAGIC = "BVRG";
const VERSION = 1;

type EncodedConstant =
  | { t: "undefined" }
  | { t: "null" }
  | { t: "boolean"; v: boolean }
  | { t: "number"; v: number }
  | { t: "bigint"; v: string }
  | { t: "string"; v: string }
  | { t: "regexp"; source: string; flags: string };

function encodeConstant(value: RegConstant): EncodedConstant {
  if (value === undefined) return { t: "undefined" };
  if (value === null) return { t: "null" };
  if (typeof value === "boolean") return { t: "boolean", v: value };
  if (typeof value === "number") return { t: "number", v: value };
  if (typeof value === "bigint") return { t: "bigint", v: value.toString() };
  if (typeof value === "string") return { t: "string", v: value };
  return { t: "regexp", source: value.source, flags: value.flags };
}

function decodeConstant(value: EncodedConstant): RegConstant {
  switch (value.t) {
    case "undefined":
      return undefined;
    case "null":
      return null;
    case "boolean":
      return value.v;
    case "number":
      return value.v;
    case "bigint":
      return BigInt(value.v);
    case "string":
      return value.v;
    case "regexp":
      return new RegExp(value.source, value.flags);
  }
}

export function serializeRegModule(module: RegModule): Uint8Array {
  const payload = JSON.stringify({
    magic: MAGIC,
    version: VERSION,
    constants: module.constants.map(encodeConstant),
    functions: module.functions.map((fn) => ({
      name: fn.name,
      paramCount: fn.paramCount,
      length: fn.length ?? fn.paramCount,
      registerCount: fn.registerCount,
      slotCount: fn.slotCount,
      code: Array.from(fn.code),
      flags: fn.flags,
    })),
    exceptions: module.exceptions ?? [],
  });
  return new TextEncoder().encode(payload);
}

export function decodeRegModule(bytes: Uint8Array): RegModule {
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
    magic?: unknown;
    version?: unknown;
    constants?: EncodedConstant[];
    functions?: {
      name?: string;
      paramCount: number;
      length?: number;
      registerCount: number;
      slotCount: number;
      code: number[];
      flags?: number;
    }[];
    exceptions?: RegExceptionEntry[];
  };
  if (parsed.magic !== MAGIC) {
    throw new Error("Byteveil VM: invalid module magic");
  }
  if (parsed.version !== VERSION) {
    throw new Error(
      `Byteveil VM: unsupported module version ${String(parsed.version)}`,
    );
  }
  const constants = (parsed.constants ?? []).map(decodeConstant);
  const functions = (parsed.functions ?? []).map((fn) => ({
    name: fn.name,
    paramCount: fn.paramCount,
    length: fn.length ?? fn.paramCount,
    registerCount: fn.registerCount,
    slotCount: fn.slotCount,
    code: Uint8Array.from(fn.code),
    flags: fn.flags ?? 0,
  }));
  return { constants, functions, exceptions: parsed.exceptions ?? [] };
}
