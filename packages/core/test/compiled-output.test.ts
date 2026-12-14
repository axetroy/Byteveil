import { describe, expect, it } from "vitest";

import { OP, obfuscate, opcodeName } from "@byteveil/core";

/**
 * 编译产物里不允许出现指令集的名字。
 *
 * 名字是**编译期**的东西：产物只带物理 Opcode 字节、常量池与函数表。这条断言
 * 防的是「某天有人把反汇编 / 诊断用的名字顺手写进载荷」——那样既泄露实现细节，
 * 又白占体积。
 *
 * 只检查长度 ≥ 6 的名字：`IN` / `LESS_THAN` / `EQUAL_LOOSE` 这类两三个字母的短名在任意标识符
 * 或 base64 片段里都可能偶然出现，断言它们会变成假失败。
 */
describe("编译产物", () => {
  it("不携带 opcode 名字与操作数形状标签", () => {
    const src = `
      function workload(rows, factor) {
        let total = 0;
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          total += row.value * factor;
          if (total > 100) total = total - row.value;
        }
        return { total, count: rows.length };
      }`;
    const { code } = obfuscate(src, { functionName: "workload" });

    const longNames = Object.values(OP)
      .map((id) => opcodeName(id))
      .filter((name) => name.length >= 6);
    expect(longNames.length).toBeGreaterThan(100);
    for (const name of longNames) {
      expect(code.includes(name), `产物里出现了指令名 ${name}`).toBe(false);
    }

    // 旧的操作数形状标签（字符串判定的时代）也必须彻底消失。
    for (const tag of [
      "slots2-const-target-short",
      "slots2-target-short",
      "depth-index",
    ]) {
      expect(code.includes(tag), `产物里出现了形状标签 ${tag}`).toBe(false);
    }
  });
});
