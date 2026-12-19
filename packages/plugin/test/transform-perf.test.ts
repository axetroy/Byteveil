import { describe, it, expect } from "vitest";
import { transformSource } from "../src/transform.js";

/** 构造指定体积（约 KB）的无指令源码，用于模拟大文件。 */
function makeLargeFile(sizeKB: number, uniqueSuffix = ""): string {
  const lines: string[] = [];
  const targetBytes = sizeKB * 1024;
  let current = 0;
  let i = 0;
  while (current < targetBytes) {
    const line = `// comment line ${i} - padding content for size simulation\n`;
    lines.push(line);
    current += Buffer.byteLength(line, "utf8");
    i++;
  }
  return lines.join("") + uniqueSuffix;
}

describe("transform 性能优化：合并扫描 + 大文件 null 不进缓存", () => {
  it("大文件（200 KB）且无需编译时返回 null，不进缓存", () => {
    const largeCode = makeLargeFile(200);
    const result = transformSource(largeCode, {}, "/src/large.js");
    expect(result).toBeNull();
  });

  it("大量不同大文件（缓存永不命中）的平均 transform 耗时应在合理范围内", () => {
    const N = 300;
    const totalStart = performance.now();
    for (let i = 0; i < N; i++) {
      const code = makeLargeFile(50, `\n// unique marker ${i}\n`);
      transformSource(code, {}, `/src/unique-${i}.js`);
    }
    const totalMs = performance.now() - totalStart;
    const avgMs = totalMs / N;
    // eslint-disable-next-line no-console
    console.log(
      `大文件 null 结果平均耗时: ${avgMs.toFixed(4)} ms (x${N}, 总 ${totalMs.toFixed(2)} ms)`,
    );
    // 宽松阈值：每次不应超过 1 ms（仅扫描 markers + 文件选择，不算 md5 哈希、不进缓存）
    expect(avgMs).toBeLessThan(1.0);
  });

  it("已含产物标记的大文件直接返回 null，不进入缓存流程", () => {
    const largeCode = `/* byteveil:v1 */\n` + makeLargeFile(100);
    const result = transformSource(largeCode, {}, "/src/processed.js");
    expect(result).toBeNull();
  });

  it("带函数级指令的小文件仍正常进入编译（不被误判为 null）", () => {
    const code = `/* @virtualize */ export function f() { return 1; }`;
    const result = transformSource(code, {}, "/src/small.js");
    expect(result).not.toBeNull();
    expect(result!.code).toContain("createRuntime");
  });
});
