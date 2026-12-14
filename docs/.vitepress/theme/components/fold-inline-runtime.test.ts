import { describe, expect, it } from "vitest";
import { obfuscate } from "byteveil";

import { foldInlineRuntime } from "./fold-inline-runtime";

/**
 * 展示层折叠：产物头部那段压缩后的运行时（约 87 KB 一整行）在编辑器里换成占位
 * 代码。折叠不改变产物本身——复制 / 下载仍取原文，所以这里断言的只是「显示文本」。
 */
const source = `/* @virtualize */ function run(){ return 6 * 7; }\nconsole.log(run());`;
const text = {
  note: "内嵌运行时 {size}：VM 解释器，机器代码。",
  hint: "仅展示层折叠；“复制产物”与“下载产物”仍是完整文本。",
};
// 真实运行时约 87 KB（压缩成一整行）；这里用等量级填充模拟「机器代码占大头」，
// 否则折叠后的说明文字反而比假运行时更长，体积断言没有意义。
const runtimeSource = `function createRuntime(){ return { call: () => 42 }; }\n${"// runtime padding\n".repeat(120)}`;

describe("foldInlineRuntime", () => {
  it("换掉机器代码，保留业务代码与体积说明", () => {
    const { code } = obfuscate(source, {
      runtime: { mode: "inline", source: runtimeSource },
    });
    const folded = foldInlineRuntime(code, text);

    expect(folded).not.toContain("return { call: () => 42 }");
    expect(folded).toContain("__byteveil.call");
    // `{size}` 被替换成易读体积，说明与提示各出现一次（注释 + 错误信息）。
    expect(folded).toMatch(/内嵌运行时 \d+(\.\d)? (B|KB|MB)/);
    expect(folded.indexOf("仅展示层折叠")).toBeGreaterThan(-1);
    expect(folded.length).toBeLessThan(code.length);
  });

  it("折叠后的文本仍是合法 JS，调用时给出明确错误", () => {
    const { code } = obfuscate(source, {
      format: "iife",
      runtime: { mode: "inline", source: runtimeSource },
    });
    const folded = foldInlineRuntime(code, text);
    // 语法必须成立，否则有人复制折叠片段会得到一堆解析错误。
    expect(() => new Function(folded)).not.toThrow();
    // 跑起来则应抛「这是展示层折叠」，而不是 undefined 解引用。
    expect(() => new Function(folded)()).toThrow(/展示层折叠/);
  });

  it("未内嵌运行时原样返回（调用方据此隐藏折叠开关）", () => {
    const { code } = obfuscate(source);
    expect(foldInlineRuntime(code, text)).toBe(code);
  });
});
