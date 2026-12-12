import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  RUNTIME_FEATURES,
  compile,
  createCoreRuntime,
  createRuntime,
  serialize,
} from "@byteveil/core";

import { classFeatureHandlers } from "../src/runtime/vm/features/classes/index.js";
import { delegationFeature } from "../src/runtime/vm/features/delegation/index.js";
import { iteratorFeatureHandlers } from "../src/runtime/vm/features/iterators/index.js";
import { methodsFeatureHandlers } from "../src/runtime/vm/features/methods/index.js";
import { resourcesFeature } from "../src/runtime/vm/features/resources/index.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "src");

function source(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

describe("架构：运行时模块边界", () => {
  it("核心解释器不 import 任何特性的实现模块", () => {
    const interpreter = source("runtime/vm/interpreter.ts");
    // 核心可以认识特性入口的 RuntimeFeature 对象（由 runtime.ts 注入），
    // 但不能直接 import 状态机 / 类构建 / 异步迭代器等实现细节。
    for (const path of [
      "features/delegation/state",
      "features/classes/private",
      "features/classes/class",
      "features/iterators/async-from-sync",
    ]) {
      expect(interpreter).not.toContain(path);
    }
  });

  it("可选特性的 handler 键与机器契约 opcode 一致", () => {
    const handlersByKey: Record<string, Record<number, unknown>> = {
      classes: classFeatureHandlers as Record<number, unknown>,
      iterators: iteratorFeatureHandlers as Record<number, unknown>,
      methods: methodsFeatureHandlers as Record<number, unknown>,
    };
    for (const def of RUNTIME_FEATURES) {
      const keys = Object.keys(handlersByKey[def.key]!)
        .map(Number)
        .sort((a, b) => a - b);
      expect(keys).toEqual([...def.opcodes].sort((a, b) => a - b));
    }
  });

  it("控制流特性自带恢复钩子，核心运行时默认具备", () => {
    expect(Object.keys(delegationFeature.resumeSites!)).toHaveLength(1);
    expect(Object.keys(resourcesFeature.resumeSites!)).toHaveLength(1);
    // 核心运行时无需额外注入即可执行 yield* / using 产物。
    const bytes = serialize(
      compile("function* f(){ yield* [1,2]; return 3; }", {
        functionName: "f",
        sourceType: "script",
      }).module,
    );
    expect(() => createCoreRuntime(bytes).call(0, [], undefined)).not.toThrow();
    expect(() => createRuntime(bytes).call(0, [], undefined)).not.toThrow();
  });
});
