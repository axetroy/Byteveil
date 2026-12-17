import { describe, expect, it } from "vitest";

import { NO_NAME, type BytecodeModule } from "../src/bytecode/container.js";
import { EnvironmentRecord } from "../src/runtime/frame.js";
import { Runtime } from "../src/runtime/vm/runtime.js";

/**
 * Runtime 的句柄缓存与函数元数据边界：闭合缓存命中 / 缺失、元数据缺失、
 * 形参个数超出快速表宽度等分支，避免冷路径在后续改动中退化。
 */
describe("Runtime 句柄缓存与函数元数据", () => {
  const module = {
    version: 12,
    featureFlags: 0,
    targetWidth: 2,
    operandWidth: 1,
    seed: 0,
    constants: ["sample"],
    functions: [
      {
        nameIndex: 0,
        paramCount: 5,
        length: 5,
        localCount: 5,
        codeOffset: 0,
        codeLength: 0,
        flags: 0,
        bodyOffset: 0,
      },
      {
        nameIndex: NO_NAME,
        paramCount: 0,
        length: 0,
        localCount: 0,
        codeOffset: 0,
        codeLength: 0,
        flags: 1,
        bodyOffset: 0,
      },
      {
        nameIndex: 0,
        paramCount: 1,
        length: 1,
        localCount: 1,
        codeOffset: 0,
        codeLength: 0,
        flags: 4,
        bodyOffset: 0,
      },
      {
        nameIndex: 0,
        paramCount: 2,
        length: 2,
        localCount: 2,
        codeOffset: 0,
        codeLength: 0,
        flags: 8,
        bodyOffset: 0,
      },
    ],
    exceptions: [],
    code: new Uint8Array(),
  } as unknown as BytecodeModule;

  it("无环境与带环境的全局句柄各自缓存", () => {
    const rt = new Runtime(module, {}, {});
    const first = rt.getGlobalFunction(0);
    expect(rt.getGlobalFunction(0)).toBe(first);
    expect(first.length).toBe(5);
    expect(first.name).toBe("sample");

    const env = new EnvironmentRecord(undefined, 0);
    const withEnv = rt.getGlobalFunction(0, env);
    expect(withEnv).not.toBe(first);
    expect(rt.getGlobalFunction(0, env)).toBe(withEnv);

    const top = rt.getTopHandle(0);
    expect(rt.getTopHandle(0)).toBe(top);
  });

  it("元数据缺失与异步 / 生成器 / 箭头函数句柄形态", () => {
    const rt = new Runtime(module, {}, {});
    const missing = rt.makeFunction(99);
    expect(missing.name).toBe("");
    expect(missing.length).toBe(0);

    const asyncFn = rt.makeFunction(1);
    expect(asyncFn.__byteveilNonConstructor).toBe(true);
    expect(asyncFn.name).toBe("");

    const generatorFn = rt.makeFunction(2);
    expect(generatorFn.__byteveilNonConstructor).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(generatorFn, "prototype")).toBe(
      true,
    );

    const arrowFn = rt.makeFunction(3);
    expect(arrowFn.__byteveilNonConstructor).toBe(true);
  });
});
