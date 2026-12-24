import { execFileSync } from "node:child_process";
import { describe, it } from "vitest";

/**
 * VM 编译侧模块（lower / assembler / IR）不得进入运行时包，产物中也不能出现
 * opcode 名字字符串。
 *
 * 这条边界靠 `scripts/check-runtime-strings.mjs` 打包校验：运行时只打包解释器、
 * 容器编解码与运行时入口，打包后的数值常量会被折叠成数字。
 */
describe("runtime bundle", () => {
  it("carries no ISA names or operand tags", () => {
    execFileSync(process.execPath, ["scripts/check-runtime-strings.mjs"], {
      cwd: process.cwd(),
      stdio: "inherit",
    });
  });
});
