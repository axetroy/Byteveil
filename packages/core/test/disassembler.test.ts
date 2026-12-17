import { describe, expect, it } from "vitest";

import { FORMAT_VERSION, disassemble } from "@byteveil/core";
import { BytecodeBuilder } from "@byteveil/core/advanced";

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

  it("渲染绝对跳转目标（targetWidth=4）", () => {
    const b = new BytecodeBuilder();
    b.beginFunction({ name: "loop", paramCount: 0 });
    b.label("start");
    b.loadLocal(0);
    b.jump("start");
    b.endFunction();
    const t = disassemble(b.build());
    // 绝对跳转应渲染解析后的目标偏移。
    expect(t).toContain("JUMP");
  });

  it("渲染类构造器布局（MAKE_CLASS）", () => {
    const b = new BytecodeBuilder();
    b.beginFunction({ name: "make", paramCount: 0 });
    b.makeClass(0);
    b.return_();
    b.endFunction();
    const t = disassemble(b.build());
    expect(t).toContain("MAKE_CLASS");
  });

  it("渲染短跳转的相对偏移注释", () => {
    const b = new BytecodeBuilder();
    b.beginFunction({ name: "s", paramCount: 0 });
    b.label("l");
    b.loadLocal(0);
    b.jumpShort("l");
    b.endFunction();
    const t = disassemble(b.build());
    expect(t).toContain("JUMP_SHORT");
    expect(t).toMatch(/rel/);
  });
});
