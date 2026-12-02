import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { obfuscate } from "@byteveil/core";

/**
 * Test262 风格 ES5 差分（基于仓库内精选 fixtures）。
 *
 * 每个用例：原生执行一次、虚拟化（fallback: native）执行一次，二者都应通过
 * （不抛 assert 失败）。真实 Test262 可用 `node tests/test262/runner.mjs --root <path>`。
 */

const dir = fileURLToPath(new URL("./fixtures/es5", import.meta.url));

function run(code: string): void {
  // 在函数作用域执行脚本；assert 失败会抛错。
  new Function(code)();
}

describe("Test262 风格 ES5 差分（fixtures）", () => {
  it("每个用例原生与虚拟化均通过", async () => {
    const files = (await readdir(dir)).filter((f) => f.endsWith(".js"));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const source = await readFile(join(dir, file), "utf8");
      expect(() => run(source), `native ${file}`).not.toThrow();
      const { code } = obfuscate(source, { fallback: "native" });
      expect(() => run(code), `virtualized ${file}`).not.toThrow();
    }
  });
});
