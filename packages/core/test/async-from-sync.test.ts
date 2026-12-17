import { describe, expect, it } from "vitest";

import { makeAsyncFromSyncIterator } from "../src/runtime/vm/features/iterators/async-from-sync.js";

// AsyncFromSyncIterator：for-await 包装仅有 Symbol.iterator 的对象。
// 纯逻辑，可直接单测 next / return / throw 三条路径的边界。
describe("makeAsyncFromSyncIterator", () => {
  it("next 返回 Promise 并包装同步结果", async () => {
    const sync = {
      next: () => ({ value: 42, done: false }),
    };
    const wrapper = makeAsyncFromSyncIterator(sync) as {
      next: () => Promise<{ value: unknown; done: boolean }>;
    };
    const result = await wrapper.next();
    expect(result).toEqual({ value: 42, done: false });
  });

  it("next 的 value 会被 await（Promise 值解包）", async () => {
    const sync = {
      next: () => ({ value: Promise.resolve(7), done: false }),
    };
    const wrapper = makeAsyncFromSyncIterator(sync) as {
      next: () => Promise<{ value: unknown; done: boolean }>;
    };
    const result = await wrapper.next();
    expect(result).toEqual({ value: 7, done: false });
  });

  it("迭代器结果非对象时 next 抛 TypeError", async () => {
    const sync = { next: () => 123 };
    const wrapper = makeAsyncFromSyncIterator(sync) as {
      next: () => Promise<unknown>;
    };
    await expect(wrapper.next()).rejects.toThrow(TypeError);
  });

  it("底层没有 return 时返回 { value, done: true }", async () => {
    const sync = { next: () => ({ done: false }) };
    const wrapper = makeAsyncFromSyncIterator(sync) as {
      return: (v?: unknown) => Promise<unknown>;
    };
    const result = await wrapper.return("sentinel");
    expect(result).toEqual({ value: "sentinel", done: true });
  });

  it("底层有 return 时调用它", async () => {
    const sync = {
      next: () => ({ done: false }),
      return: (v: unknown) => ({ value: v, done: true }),
    };
    const wrapper = makeAsyncFromSyncIterator(sync) as {
      return: (v?: unknown) => Promise<unknown>;
    };
    const result = await wrapper.return("x");
    expect(result).toEqual({ value: "x", done: true });
  });

  it("底层没有 throw 时关闭迭代器并 reject", async () => {
    const closed: unknown[] = [];
    const sync = {
      next: () => ({ done: false }),
      return: (...args: unknown[]) => {
        closed.push(args);
        return { done: true };
      },
    };
    const wrapper = makeAsyncFromSyncIterator(sync) as {
      throw: (v?: unknown) => Promise<unknown>;
    };
    const err = new Error("boom");
    await expect(wrapper.throw(err)).rejects.toBe(err);
    // 关闭迭代器被调用（无参）。
    expect(closed).toHaveLength(1);
  });

  it("底层有 throw 时调用它", async () => {
    const sync = {
      next: () => ({ done: false }),
      throw: (v: unknown) => ({ value: v, done: true }),
    };
    const wrapper = makeAsyncFromSyncIterator(sync) as {
      throw: (v?: unknown) => Promise<unknown>;
    };
    const result = await wrapper.throw("e");
    expect(result).toEqual({ value: "e", done: true });
  });

  it("return / throw 方法非函数时抛 TypeError", async () => {
    const sync = {
      next: () => ({ done: false }),
      return: 123,
      throw: 456,
    };
    const wrapper = makeAsyncFromSyncIterator(sync) as {
      return: () => Promise<unknown>;
      throw: () => Promise<unknown>;
    };
    await expect(wrapper.return()).rejects.toThrow(TypeError);
    await expect(wrapper.throw()).rejects.toThrow(TypeError);
  });

  it("包装对象带有 Symbol.asyncIterator 自引用", () => {
    const sync = { next: () => ({ done: false }) };
    const wrapper = makeAsyncFromSyncIterator(sync) as {
      [Symbol.asyncIterator]: () => unknown;
    };
    expect(wrapper[Symbol.asyncIterator]()).toBe(wrapper);
  });
});
