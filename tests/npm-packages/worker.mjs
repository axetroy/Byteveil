/**
 * 真实 npm 包回归测试 worker。
 *
 * 主线程负责下载、解析、筛选与编译；worker 只负责执行原生函数与 VM 函数并
 * 比较结果。执行放在独立 worker 中，主线程可以在超时后终止它，避免某个
 * 真实包函数死循环拖住整个测试。
 */

import { parentPort } from "node:worker_threads";

import { createExecutor } from "../../packages/core/dist/advanced.js";

/** 把返回值 / 实参规范化为可稳定比较的 JSON 值。 */
function encode(value, seen = new Set(), depth = 0) {
  if (value === null) return null;
  const type = typeof value;
  if (type === "undefined") return { $: "undefined" };
  if (type === "number") {
    if (Number.isNaN(value)) return { $: "nan" };
    if (Object.is(value, -0)) return { $: "neg0" };
    if (value === Infinity) return { $: "inf" };
    if (value === -Infinity) return { $: "-inf" };
    return value;
  }
  if (type === "bigint") return { $: "bigint", value: String(value) };
  if (type === "string" || type === "boolean") return value;
  if (type === "symbol")
    return { $: "symbol", value: String(value.description) };
  if (type === "function") return { $: "function" };
  if (depth > 6) return { $: "depth" };
  if (typeof value === "object") {
    if (seen.has(value)) return { $: "cycle" };
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => encode(item, seen, depth + 1));
      }
      if (value instanceof Map) {
        return {
          $: "Map",
          entries: [...value].map(([key, item]) => [
            encode(key, seen, depth + 1),
            encode(item, seen, depth + 1),
          ]),
        };
      }
      if (value instanceof Set) {
        return {
          $: "Set",
          values: [...value].map((item) => encode(item, seen, depth + 1)),
        };
      }
      if (value instanceof RegExp) {
        return { $: "RegExp", value: String(value) };
      }
      if (value instanceof Error) {
        return { $: "Error", name: value.name };
      }
      const keys = Object.keys(value).sort();
      return {
        $: "object",
        entries: keys.map((key) => [key, encode(value[key], seen, depth + 1)]),
      };
    } finally {
      seen.delete(value);
    }
  }
  return { $: type };
}

function makeArgs(arity, variant) {
  const numbers = [3, 2, 1, 4, 0, -1, 10, 5];
  const strings = ["abc", "Hello World", "a,b,c", "", "xyz", "0", "true", "a"];
  const mixed = [[3, 1, 2], { a: 1, b: 2 }, null, true, 0, "x", [1, 2, 3], 2];
  return Array.from({ length: arity }, (_, index) => {
    if (variant === 0) return numbers[index % numbers.length];
    if (variant === 1) return strings[index % strings.length];
    const value = mixed[index % mixed.length];
    return structuredClone(value);
  });
}

function errorName(error) {
  try {
    const name = error?.constructor?.name;
    return typeof name === "string" ? name : typeof error;
  } catch {
    return "unknown";
  }
}

function runOutcome(run, args) {
  try {
    const value = run(args);
    return { ok: true, value: encode(value), args: encode(args) };
  } catch (error) {
    let argsValue;
    try {
      argsValue = encode(args);
    } catch {
      argsValue = { $: "unencodable" };
    }
    return { ok: false, error: errorName(error), args: argsValue };
  }
}

function createNative(snippet, strict) {
  const prefix = strict ? '"use strict";\n' : "";
  return new Function(`${prefix}return (${snippet});`)();
}

function runTask(task) {
  const result = {
    testedFunctions: 0,
    testedCases: 0,
    failedCases: 0,
    failures: [],
    ignored: {},
    skippedItems: 0,
  };
  const ignore = (reason) => {
    result.ignored[reason] = (result.ignored[reason] ?? 0) + 1;
  };

  for (const item of task.items) {
    let nativeFn;
    try {
      nativeFn = createNative(item.snippet, item.strict);
    } catch {
      ignore("nativeParseError");
      result.skippedItems++;
      continue;
    }
    if (typeof nativeFn !== "function") {
      ignore("nativeNotFunction");
      result.skippedItems++;
      continue;
    }

    let executor;
    try {
      executor = createExecutor(item.module);
    } catch {
      ignore("runtimeCreateError");
      result.skippedItems++;
      continue;
    }

    result.testedFunctions++;
    const variants = item.arity === 0 ? 1 : 3;
    let itemFailed = false;
    for (let variant = 0; variant < variants; variant++) {
      const nativeArgs = makeArgs(item.arity, variant);
      const vmArgs = makeArgs(item.arity, variant);
      const native = runOutcome((args) => nativeFn(...args), nativeArgs);
      const vm = runOutcome((args) => executor.call(0, args), vmArgs);
      result.testedCases++;
      if (JSON.stringify(native) !== JSON.stringify(vm)) {
        itemFailed = true;
        result.failedCases++;
        if (result.failures.length < 20) {
          result.failures.push({
            file: item.file,
            name: item.name,
            variant,
            args: nativeArgs,
            native,
            vm,
          });
        }
      }
    }
    if (itemFailed) result.failedFunctions = (result.failedFunctions ?? 0) + 1;
  }
  return result;
}

parentPort.on("message", (task) => {
  try {
    const result = runTask(task);
    parentPort.postMessage({ status: "ok", id: task.id, ...result });
  } catch (error) {
    parentPort.postMessage({
      status: "workerError",
      id: task.id,
      error: String(error?.stack ?? error),
    });
  }
});
