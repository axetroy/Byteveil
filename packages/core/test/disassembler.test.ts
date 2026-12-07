import { describe, expect, it } from "vitest";

import { BytecodeBuilder, FORMAT_VERSION, disassemble } from "@byteveil/core";

function sample() {
  const b = new BytecodeBuilder();
  b.beginFunction({ name: "add", paramCount: 2 });
  b.loadLocal(0).loadLocal(1).add().return_();
  b.endFunction();
  return b.build();
}

describe("反汇编器", () => {
  const text = disassemble(sample());

  it("包含模块头与常量池", () => {
    expect(text).toContain(`Byteveil 字节码 v${FORMAT_VERSION}`);
    expect(text).toContain("常量池");
  });

  it("包含函数名与逻辑指令", () => {
    expect(text).toContain("add");
    expect(text).toContain("LOAD_LOCAL");
    expect(text).toContain("ADD");
    expect(text).toContain("RETURN");
  });

  it("为每条指令标注代码偏移", () => {
    expect(text).toMatch(/\d+: LOAD_LOCAL/);
  });
});
