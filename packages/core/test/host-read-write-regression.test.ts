import { describe, expect, it } from "vitest";

import { createRuntime, obfuscate } from "@byteveil/core";

/** 与宿主绑定测试同一口径：产物与宿主声明处在同一个函数作用域。 */
function load<T>(code: string, returnExpr: string): T {
  const factory = new Function(
    "createRuntime",
    `${code}\nreturn (${returnExpr});`,
  );
  return factory(createRuntime) as T;
}

/**
 * 轻量只读桥接的回归锁：自引用函数名之外，VM 必须始终能读写宿主变量。
 *
 * 轻量路径只在「桥接名全是目标函数名、且静态证明未写入」时启用；下面两组
 * 分别覆盖「递归函数同时读写其它宿主变量」与「自引用名本身被写入」，
 * 两种情况下都必须回退到完整的可写 accessor。
 */
describe("VM 读写宿主变量（轻量桥接回归）", () => {
  it("递归函数读写其它宿主变量时，宿主写入 VM 可见且 VM 写入宿主可见", () => {
    const src = `
      let acc = 0;
      /* @virtualize */
      function recur(n) {
        if (n <= 0) return acc;
        acc += n;
        return recur(n - 1);
      }
    `;
    const { code } = obfuscate(src);
    // 桥接名不全是目标函数名 → 不走轻量路径。
    expect(code).toContain("__bv_bridge");

    const api = load<{
      run: (n: number) => number;
      read: () => number;
      set: (v: number) => void;
    }>(code, `{ run: recur, read: () => acc, set: (v) => { acc = v; } }`);

    // VM 写入宿主：acc 累加对宿主可见。
    expect(api.run(3)).toBe(6);
    expect(api.read()).toBe(6);
    // 宿主写入变量：VM 读到新值。
    api.set(10);
    expect(api.run(0)).toBe(10);
  });

  it("自引用函数名被写入时回退到可写桥接，VM 写入对宿主可见", () => {
    const src = `
      /* @virtualize */
      function selfWrite(n) {
        if (n <= 0) { selfWrite = 9; return 42; }
        return selfWrite(n - 1);
      }
    `;
    const { code } = obfuscate(src);
    // 桥接名虽是目标函数名，但静态检测发现它被写入 → 不走轻量路径。
    expect(code).toContain("__bv_bridge");

    const api = load<{
      run: (n: number) => number;
      read: () => unknown;
    }>(code, `{ run: selfWrite, read: () => selfWrite }`);

    expect(api.run(1)).toBe(42);
    expect(api.read()).toBe(9);
  });

  it("轻量路径只用于自引用名，不削弱其它宿主绑定的读写", () => {
    const src = `
      let state = 0;
      /* @virtualize */
      function fib(n) {
        if (n <= 1) return n;
        state += 1;
        return fib(n - 1) + fib(n - 2);
      }
    `;
    const { code } = obfuscate(src);
    // 出现非自引用桥接名 → 全部走完整可写桥接。
    expect(code).toContain("__bv_bridge");

    const api = load<{
      run: (n: number) => number;
      read: () => number;
    }>(code, `{ run: fib, read: () => state }`);

    expect(api.run(4)).toBe(3);
    expect(api.read()).toBeGreaterThan(0);
  });
});
