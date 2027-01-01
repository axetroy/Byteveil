/**
 * 展示层共用的字节码文件辅助函数：从虚拟化产物中取出字节码、读取 .byteveil 元信息。
 *
 * Playground 的「字节码」页签与「从字节码文件运行」都走这里，保证下载、展示、上传
 * 校验读到的是同一份字节。
 */

import { NO_NAME, decode, type BytecodeModule } from "byteveil";

/** 一份 .byteveil 字节码的元信息，用于界面展示与上传前校验。 */
export interface BytecodeMeta {
  /** 字节码本身的大小（字节），不含运行时与包装。 */
  size: number;
  /** 字节码格式版本。 */
  version: number;
  /** 函数表中的函数数量。 */
  functionCount: number;
  /** 入口（函数表第 0 项）的名称；匿名函数为 null。 */
  entry: string | null;
}

/** 读取入口（函数表第 0 项）的名称；无名函数或索引越界返回 null。 */
export function entryFunctionName(module: BytecodeModule): string | null {
  const fn = module.functions[0];
  if (!fn || fn.nameIndex === NO_NAME) return null;
  const name = module.constants[fn.nameIndex];
  return typeof name === "string" && name.length > 0 ? name : null;
}

/** 解码字节码并提取元信息；魔数 / 版本 / 结构非法时抛出 decode 的原始错误。 */
export function readBytecodeMeta(bytes: Uint8Array): BytecodeMeta {
  const module = decode(bytes);
  return {
    size: bytes.byteLength,
    version: module.version,
    functionCount: module.functions.length,
    entry: entryFunctionName(module),
  };
}

/** 从虚拟化产物中取出内嵌的 base64 字节码；找不到时返回 null。 */
export function extractProductBytecode(code: string): Uint8Array | null {
  const match = code.match(/createRuntime\("([A-Za-z0-9+/=]+)"/);
  if (!match) return null;
  const binary = atob(match[1]!);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
