/**
 * 字节码的文本传输编码。
 *
 * 产物把字节码写成 base64 字符串，而不是十进制数组：后者每字节约占 3.6 个
 * 字符，会让小函数的产物膨胀数倍。运行时在创建实例时解码；构建侧与浏览器
 * 共用同一编码，避免在产物里再内联一份解码器。
 */

import { BytecodeFormatError } from "./reader.js";

// tsconfig 只加载 ES2022 lib；Node >= 20 与浏览器都提供这两个全局函数。
declare const atob: (data: string) => string;
declare const btoa: (data: string) => string;

/** 把字节数组编码为 base64。 */
export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const end = Math.min(i + chunkSize, bytes.length);
    for (let j = i; j < end; j++) binary += String.fromCharCode(bytes[j]!);
  }
  return btoa(binary);
}

/** 解码 base64 字节码；非法输入统一转为 BytecodeFormatError。 */
export function decodeBase64(input: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(input);
  } catch {
    throw new BytecodeFormatError("invalid base64 bytecode");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
