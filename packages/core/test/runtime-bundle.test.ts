import { execFileSync } from "node:child_process";
import { describe, it } from "vitest";

/**
 * ISA 语义层（名字 / 特性归属 / 操作数标签）不得进入运行时包。
 *
 * 指令集元数据约 34 KB，运行时只需要操作数形状（199 字节的布局表）。这条
 * 边界靠 `scripts/check-runtime-strings.mjs` 打包校验：语义层模块不在打包图里，
 * 产物中也不能出现任何 opcode 名字或形状标签。
 */
describe("runtime bundle", () => {
  it("carries no ISA names or operand tags", () => {
    execFileSync(process.execPath, ["scripts/check-runtime-strings.mjs"], {
      cwd: process.cwd(),
      stdio: "inherit",
    });
  });
});
