import { describe, expect, it } from "vitest";

import { compile, decode, serialize, validateModule } from "@byteveil/core";
import { collectUsedOpcodes, execute } from "@byteveil/core/advanced";

const FIB = `
function fib(n) {
  if (n < 2) return n;
  return fib(n - 1) + fib(n - 2);
}`;

function fibModule() {
  return compile(FIB).module;
}

describe("v15 紧凑 Opcode 编码", () => {
  it("按实际使用的 opcode 并集建立映射，代码段由 u16 变 u8", () => {
    const module = fibModule();
    const used = collectUsedOpcodes(module);
    const bytes = serialize(module);
    // 位 2 标记物理 opcode 为单字节。
    expect(bytes[6]! & 4).toBe(4);

    const decoded = decode(bytes);
    expect(decoded.opcodeWidth).toBe(1);
    expect(decoded.opcodeOrder).toHaveLength(used.size);
    expect(new Set(decoded.opcodeOrder)).toEqual(used);
    expect(Array.from(decoded.code)).toEqual(Array.from(module.code));
    validateModule(decoded);
    expect(execute(decoded, { args: [10] })).toBe(55);
  });

  it("同样输入下比 u16 编码更短，且仍可执行", () => {
    // 用重复指令较多的函数：指令条数明显多于并集 opcode 数，紧凑编码才有稳定收益
    // （fib 在无接收者调用融合后只剩很少指令，并集表开销已接近 opcode 节省）。
    const body = Array.from({ length: 20 }, () => "s += n;").join("");
    const { module } = compile(`function f(n){let s=0;${body}return s;}`);
    const compact = serialize(module);
    const legacy = serialize({ ...module, opcodeWidth: 2 });
    expect(compact.length).toBeLessThan(legacy.length);

    const decoded = decode(compact);
    expect(execute(decoded, { args: [3] })).toBe(60);
  });

  it("种子决定并集顺序：同种子稳定、异种子不同", () => {
    const module = fibModule();
    const a = decode(serialize({ ...module, seed: 42 }));
    const b = decode(serialize({ ...module, seed: 42 }));
    const c = decode(serialize({ ...module, seed: 7 }));

    expect(a.opcodeOrder).toEqual(b.opcodeOrder);
    expect(a.opcodeOrder).not.toEqual(c.opcodeOrder);
    // 映射变了，但逻辑代码与执行结果不变。
    expect(Array.from(a.code)).toEqual(Array.from(c.code));
    expect(execute(c, { args: [7] })).toBe(13);
  });

  it("显式 u16 编码仍可往返（旧映射路径）", () => {
    const module = fibModule();
    const bytes = serialize({ ...module, opcodeWidth: 2, seed: 2026 });
    expect(bytes[6]! & 4).toBe(0);

    const decoded = decode(bytes);
    expect(decoded.opcodeWidth).toBe(2);
    expect(decoded.opcodeOrder).toBeUndefined();
    expect(Array.from(decoded.code)).toEqual(Array.from(module.code));
    expect(execute(decoded, { args: [6] })).toBe(8);
  });

  it("重复序列化保留映射，不产生漂移", () => {
    const first = decode(serialize({ ...fibModule(), seed: 99 }));
    const second = decode(serialize(first));
    expect(second.opcodeOrder).toEqual(first.opcodeOrder);
    expect(Array.from(second.code)).toEqual(Array.from(first.code));
    expect(serialize(second)).toEqual(serialize(first));
  });
});
