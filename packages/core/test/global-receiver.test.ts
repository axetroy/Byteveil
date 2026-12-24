import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
import { executeFunction } from "@byteveil/core/advanced";

/**
 * 全局操作的 receiver 语义。
 *
 * 产物把 VM 的 globals 建成 `Object.create(globalThis)`，桥接绑定是它的自有
 * 属性，其余全局名沿原型链落到真正的全局对象。浏览器里 `window` / `document`
 * / `location` 这类 [LegacyUnforgeable] 属性是全局对象上的原生 accessor，用
 * 派生对象当 this 会抛 "Illegal invocation"（issue #10）。这里用一个临时 accessor
 * 模拟这种宿主属性：只有 receiver 是 globalThis 时才读写，否则抛错。
 */
const PROBE = "__byteveilGlobalReceiverProbe";

function withNativeGlobalAccessor<T>(run: (globals: object) => T): T {
  let value = { location: { origin: "https://example.com" } };
  Object.defineProperty(globalThis, PROBE, {
    get() {
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      return value;
    },
    set(next) {
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      value = next;
    },
    configurable: true,
    enumerable: true,
  });
  try {
    // 与产物一致：globals 派生自 globalThis，被桥接的宿主绑定是自有属性。
    const globals = Object.create(globalThis) as Record<string, unknown>;
    Object.defineProperty(globals, "SCOPE", {
      get: () => "share-links:v1",
      configurable: true,
    });
    return run(globals);
  } finally {
    Reflect.deleteProperty(globalThis, PROBE);
  }
}

function run(source: string, globals: object): unknown {
  const { module } = compile(source, { functionName: "f" });
  return executeFunction(module, 0, { args: [], globalObject: globals });
}

describe("全局操作的 receiver", () => {
  it("派生自 globalThis 的 globals 仍能读取宿主原生 accessor", () => {
    const source = `function f() {
      const origin = typeof ${PROBE} !== 'undefined' && ${PROBE}.location ? ${PROBE}.location.origin || '' : ''
      return SCOPE + ':' + origin
    }`;

    withNativeGlobalAccessor((globals) => {
      expect(run(source, globals)).toBe("share-links:v1:https://example.com");
    });
  });

  it("派生自 globalThis 的 globals 仍能写入宿主原生 accessor", () => {
    const source = `function f() {
      ${PROBE} = { location: { origin: "https://written.example" } };
      return ${PROBE}.location.origin;
    }`;

    withNativeGlobalAccessor((globals) => {
      expect(run(source, globals)).toBe("https://written.example");
    });
  });

  it("sloppy 函数的 this 是真正的全局对象", () => {
    withNativeGlobalAccessor((globals) => {
      expect(run(`function f() { return this === globalThis; }`, globals)).toBe(
        true,
      );
      expect(
        run(`function f() { return this.${PROBE}.location.origin; }`, globals),
      ).toBe("https://example.com");
      // 宿主桥接绑定不是全局对象属性，不能从 this 泄漏。
      expect(
        run(`function f() { return this.SCOPE; }`, globals),
      ).toBeUndefined();
    });
  });

  it("Proxy globals 仍完整经过 has / getOwnPropertyDescriptor / get 陷阱", () => {
    const target = Object.create({ inherited: 7 });
    const calls: string[] = [];
    const globals = new Proxy(target, {
      has(t, key) {
        if (key === "inherited") calls.push("has");
        return Reflect.has(t, key);
      },
      getOwnPropertyDescriptor(t, key) {
        if (key === "inherited") calls.push("gopd");
        return Reflect.getOwnPropertyDescriptor(t, key);
      },
      get(t, key, receiver) {
        if (key === "inherited") calls.push("get");
        return Reflect.get(t, key, receiver);
      },
    });
    expect(run(`function f() { return inherited; }`, globals)).toBe(7);
    expect(calls).toEqual(["has", "gopd", "get"]);
  });

  it("普通全局对象保持用自身作 receiver", () => {
    const globals = {
      value: 7,
      get doubled() {
        if (this !== globals) throw new TypeError("Illegal invocation");
        return this.value * 2;
      },
    };
    expect(run(`function f() { return doubled; }`, globals)).toBe(14);
    expect(run(`function f() { return typeof doubled; }`, globals)).toBe(
      "number",
    );
  });
});
