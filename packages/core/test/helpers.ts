/**
 * 测试公共工具：原生执行与 VM 执行的统一入口。
 *
 * 差分测试约定：`native` 与 `runVM` 签名一致（source、name、args、thisValue、
 * globalObject），只有执行引擎不同，便于逐用例对比返回值 / 异常 / 副作用。
 */
import { expect } from "vitest";

import { compile, executeFunction } from "@byteveil/core";

/** 通过 new Function 提取原生函数并直接执行，返回其结果。 */
export function native(
  source: string,
  name: string,
  args: unknown[] = [],
  thisValue?: unknown,
  _globalObject?: object,
): unknown {
  const fn = new Function(`${source}\nreturn ${name};`)() as (
    this: unknown,
    ...a: unknown[]
  ) => unknown;
  return fn.apply(thisValue, args);
}

/** 编译并在 VM 中执行入口函数（同步入口返回值，async 入口返回 Promise）。 */
export function runVM(
  source: string,
  name: string,
  args: unknown[] = [],
  thisValue?: unknown,
  globalObject?: object,
): unknown {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  return executeFunction(module, 0, { args, thisValue, globalObject });
}

/** async 入口：等待 VM 调度完成后返回结果。 */
export async function runVMAsync(
  source: string,
  name: string,
  args: unknown[] = [],
  thisValue?: unknown,
  globalObject?: object,
): Promise<unknown> {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  return (await executeFunction(module, 0, {
    args,
    thisValue,
    globalObject,
  })) as unknown;
}

/**
 * 断言 VM 结果既等于预期值，又与原生一致。
 * 用于差分测试：同时校验「正确」与「与宿主一致」。
 */
export function expectVM(
  source: string,
  name: string,
  expected: unknown,
  args: unknown[] = [],
  thisValue?: unknown,
  globalObject?: object,
): void {
  const vm = runVM(source, name, args, thisValue, globalObject);
  expect(vm).toEqual(expected);
  expect(vm).toEqual(native(source, name, args, thisValue, globalObject));
}

/** async 入口的 expectVM 变体。 */
export async function expectVMAsync(
  source: string,
  name: string,
  expected: unknown,
  args: unknown[] = [],
  thisValue?: unknown,
  globalObject?: object,
): Promise<void> {
  const vm = await runVMAsync(source, name, args, thisValue, globalObject);
  expect(vm).toEqual(expected);
  expect(vm).toEqual(await native(source, name, args, thisValue, globalObject));
}

/** 仅断言 VM 结果与原生执行一致（不指定期望值）。用于差分测试。 */
export function expectVMMatchesNative(
  source: string,
  name = "f",
  args: unknown[] = [],
  thisValue?: unknown,
  globalObject?: object,
): void {
  const vm = runVM(source, name, args, thisValue, globalObject);
  expect(vm).toEqual(native(source, name, args, thisValue, globalObject));
}

/** async 入口的 expectVMMatchesNative 变体。 */
export async function expectVMMatchesNativeAsync(
  source: string,
  name = "f",
  args: unknown[] = [],
  thisValue?: unknown,
  globalObject?: object,
): Promise<void> {
  const vm = await runVMAsync(source, name, args, thisValue, globalObject);
  expect(vm).toEqual(await native(source, name, args, thisValue, globalObject));
}
