import { expect, it } from "vitest";

import { FORMAT_VERSION, decode, obfuscate } from "byteveil";
import { extractProductBytecode, readBytecodeMeta } from "./bytecode-file";

const SOURCE = `// @virtualize
function sum(n) {
  let total = 0;
  for (let i = 1; i <= n; i++) total += i;
  return total;
}
console.log(sum(10));
`;

it("从产物中取出的字节码与运行时使用的一致，并能读出元信息", () => {
  const { code } = obfuscate(SOURCE, { format: "iife" });
  const bytes = extractProductBytecode(code);
  expect(bytes).not.toBeNull();
  const meta = readBytecodeMeta(bytes!);
  expect(meta.version).toBe(FORMAT_VERSION);
  expect(meta.size).toBe(bytes!.byteLength);
  // 展示层元信息与解码结果一致（入口名取自函数表第 0 项）
  const module = decode(bytes!);
  expect(meta.functionCount).toBe(module.functions.length);
  expect(meta.entry).toBe("sum");
});

it("压缩字节码同样能从产物中取出并解析", () => {
  const { code } = obfuscate(SOURCE, { format: "iife", compression: true });
  const bytes = extractProductBytecode(code);
  expect(bytes).not.toBeNull();
  const meta = readBytecodeMeta(bytes!);
  expect(meta.version).toBe(FORMAT_VERSION);
  expect(meta.entry).toBe("sum");
});

it("非字节码输入抛出解码错误，而不是静默返回空信息", () => {
  expect(() => readBytecodeMeta(new Uint8Array([1, 2, 3, 4]))).toThrow(
    /magic mismatch/,
  );
});

it("产物中没有内嵌运行时初始化时返回 null", () => {
  expect(extractProductBytecode("console.log(1);")).toBeNull();
});
