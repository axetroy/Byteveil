import { deepStrictEqual } from "node:assert/strict";

export function validateScenario(scenario, nativeFn, vmFn) {
  const nativeArgs = structuredClone(scenario.args);
  const vmArgs = structuredClone(scenario.args);
  const nativeResult = nativeFn(...nativeArgs);
  const vmResult = vmFn(...vmArgs);
  deepStrictEqual(vmResult, nativeResult, `${scenario.name}: 返回值不一致`);
  deepStrictEqual(vmArgs, nativeArgs, `${scenario.name}: 参数副作用不一致`);
  if (Object.hasOwn(scenario, "expected")) {
    deepStrictEqual(
      nativeResult,
      scenario.expected,
      `${scenario.name}: 结果错误`,
    );
  }
}

export function validateBaseline(base, protocol, names) {
  if (base.protocol !== protocol) {
    throw new Error(
      `基线口径不匹配：${base.protocol ?? "未标注"}，需要 ${protocol}`,
    );
  }
  if (!Array.isArray(base.results)) throw new Error("基线缺少 results");
  const results = new Map(base.results.map((result) => [result.name, result]));
  if (results.size !== base.results.length || results.size !== names.length) {
    throw new Error("基线场景重复或数量不匹配");
  }
  for (const name of names) {
    const result = results.get(name);
    if (
      !result ||
      !Number.isFinite(result.vmMs) ||
      result.vmMs <= 0 ||
      !Number.isFinite(result.compileMs) ||
      result.compileMs <= 0
    ) {
      throw new Error(`基线场景缺失或数据无效：${name}`);
    }
  }
}
