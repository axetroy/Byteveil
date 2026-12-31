import { describe, expect, it } from "vitest";
import {
  validateBaseline,
  validateScenario,
} from "../benchmarks/validation.mjs";

describe("基准场景校验", () => {
  it("验证结果、参数副作用和预期结果", () => {
    const scenario = { name: "sum", args: [{ value: 1 }], expected: 2 };
    const increment = (arg) => ++arg.value;
    expect(() =>
      validateScenario(scenario, increment, increment),
    ).not.toThrow();
    expect(scenario.args[0].value).toBe(1);
    expect(() => validateScenario(scenario, increment, () => 2)).toThrow(
      "参数副作用不一致",
    );
    expect(() => validateScenario(scenario, increment, () => 3)).toThrow(
      "返回值不一致",
    );
    expect(() =>
      validateScenario({ ...scenario, expected: 3 }, increment, increment),
    ).toThrow("结果错误");
  });
});

describe("基准口径校验", () => {
  const baseline = {
    protocol: "v2",
    results: [{ name: "sum", compileMs: 1, vmMs: 2 }],
  };

  it("拒绝不同口径、缺失场景和无效耗时", () => {
    expect(() => validateBaseline(baseline, "v2", ["sum"])).not.toThrow();
    expect(() => validateBaseline(baseline, "v1", ["sum"])).toThrow("口径");
    expect(() => validateBaseline(baseline, "v2", ["other"])).toThrow("场景");
    expect(() =>
      validateBaseline(
        { ...baseline, results: [{ name: "sum", compileMs: 1, vmMs: 0 }] },
        "v2",
        ["sum"],
      ),
    ).toThrow("数据无效");
  });
});
