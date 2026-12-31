/**
 * 测试公共工具：原生执行与 VM 执行的统一入口。
 *
 * 差分测试约定：`native` 与 `runVM` 签名一致（source、name、args、thisValue、
 * globalObject），只有执行引擎不同，便于逐用例对比返回值 / 异常 / 副作用。
 */
import { expect } from "vitest";

import { compile } from "@byteveil/core";
import { executeFunction } from "@byteveil/core/advanced";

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

/** 捕获同步执行抛出的错误构造器名（无异常时返回空串）。 */
function thrownName(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (
      (error as { constructor?: { name?: string } })?.constructor?.name ?? ""
    );
  }
  return "";
}

/**
 * 差分断言原生与 VM 都抛出指定类型的错误（按错误构造器名比较）。
 * 用于异常语义测试：既验证 VM 行为，又确保与宿主一致。
 */
export function expectVMThrows(
  source: string,
  name: string,
  errorName: string,
  args: unknown[] = [],
  thisValue?: unknown,
  globalObject?: object,
): void {
  expect(
    thrownName(() => native(source, name, args, thisValue, globalObject)),
  ).toBe(errorName);
  expect(
    thrownName(() => runVM(source, name, args, thisValue, globalObject)),
  ).toBe(errorName);
}

/** 收集模块常量池中 LOOP_PLAN 计划的 kind 列表（按常量池顺序）。 */
export function loopPlanKinds(module: {
  readonly constants: readonly unknown[];
}): number[] {
  const kinds: number[] = [];
  for (const value of module.constants) {
    if (typeof value !== "string" || !value.startsWith('{"k":')) continue;
    try {
      const parsed = JSON.parse(value) as { k?: unknown };
      if (typeof parsed.k === "number") kinds.push(parsed.k);
    } catch {
      // 非计划字符串，忽略
    }
  }
  return kinds;
}
