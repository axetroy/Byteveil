import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { obfuscate } from "byteveil";

/**
 * Playground 的示例必须是纯 JavaScript。
 *
 * 输入最终交给 `obfuscate()`（acorn 解析），TypeScript 的类型标注在这里没有编译器处理，
 * 会直接报语法错误，用户点「运行」只会看到一句 SyntaxError。这个用例把示例源码抽出来
 * 逐个编译一遍，防止再把 `x: number` 之类写回示例里。
 */
const vuePath = fileURLToPath(new URL("./Playground.vue", import.meta.url));

/** 故意展示不支持语法的示例：`with` 在严格模式下本身就不是合法模块代码。 */
const INTENTIONALLY_INVALID = new Set(["unsupported"]);

function extractExamples(): { name: string; code: string }[] {
  const file = readFileSync(vuePath, "utf8");
  const start = file.indexOf("const examples: Example[] = [");
  const end = file.indexOf("\n];", start);
  expect(start, "找不到 examples 数组").toBeGreaterThan(-1);
  expect(end, "找不到 examples 数组结尾").toBeGreaterThan(start);

  const block = file.slice(start, end);
  const pattern = /name: "([^"]+)",[\s\S]*?code: `([\s\S]*?)`,\n {2}\},/g;
  const found: { name: string; code: string }[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(block)) !== null) {
    found.push({ name: match[1]!, code: match[2]! });
  }
  return found;
}

it("Playground 示例都是可编译的纯 JavaScript", () => {
  const examples = extractExamples();
  // 数量少于预期说明抽取正则失效了，别让它静默通过。
  expect(examples.length).toBeGreaterThanOrEqual(10);

  const failures: string[] = [];
  for (const { name, code } of examples) {
    if (INTENTIONALLY_INVALID.has(name)) continue;
    try {
      // `fallback: "native"` 不会抛错，只看编译结果的诊断：示例必须真的被虚拟化。
      const { diagnostics } = obfuscate(code, { fallback: "native" });
      const codes = diagnostics.map((d) => d.code);
      if (!codes.includes("BYV100") || codes.includes("BYV102")) {
        failures.push(`${name}: 没有虚拟化任何函数 (${codes.join(", ")})`);
        continue;
      }
      const fallback = diagnostics.find((d) => d.code === "BYV101");
      if (fallback) failures.push(`${name}: ${fallback.message}`);
    } catch (err) {
      failures.push(`${name}: ${String(err)}`);
    }
  }

  expect(failures).toEqual([]);
});

it("整模块虚拟化示例可用 moduleBody 编译", () => {
  const example = extractExamples().find((item) => item.name === "moduleBody");
  expect(example, "找不到 moduleBody 示例").toBeDefined();
  const { diagnostics } = obfuscate(example!.code, {
    fallback: "native",
    moduleBody: true,
  });
  const codes = diagnostics.map((d) => d.code);
  expect(codes).toContain("BYV100");
  expect(codes).not.toContain("BYV101");
  expect(codes).not.toContain("BYV102");
});
