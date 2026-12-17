import { describe, expect, it } from "vitest";

import { compile, createRuntime, obfuscate } from "@byteveil/core";

import { buildHostBridge } from "../src/obfuscate/host-bindings.js";

/**
 * 在函数作用域里执行产物，模拟产物与宿主声明同处一个作用域的真实场景。
 *
 * 与打包器输出等价：`var __bv_globals` 与 `const` 声明都在同一个函数体里，
 * 所以 getter 能闭包到那些绑定。原生模块作用域同理。
 */
function load<T>(code: string, returnExpr: string): T {
  const factory = new Function(
    "createRuntime",
    `${code}\nreturn (${returnExpr});`,
  );
  return factory(createRuntime) as T;
}

describe("宿主绑定桥接", () => {
  it("compile 收集未解析名", () => {
    const { unresolved } = compile("function f(){ return FACTOR + other; }", {
      functionName: "f",
    });
    expect([...unresolved].sort()).toEqual(["FACTOR", "other"]);
  });

  it("模块顶层 const 通过 accessor 桥接并可读", () => {
    const src = `
      const FACTOR = 3;
      /* @virtualize */
      function mul(x) { return x * FACTOR; }
    `;
    const { code, diagnostics } = obfuscate(src, { format: "module" });

    expect(code).toContain('__bv_bridge(__bv_globals, "FACTOR"');
    expect(code).toContain("function () { return FACTOR; }");
    expect(diagnostics.some((d) => d.code === "BYV106")).toBe(true);

    const { mul } = load<{ mul: (x: number) => number }>(code, "{ mul }");
    expect(mul(4)).toBe(12);
  });

  it("let 是活绑定：VM 写入后宿主可见，宿主写入后 VM 可见", () => {
    const src = `
      let counter = 0;
      /* @virtualize */
      function bump() { counter = counter + 1; return counter; }
    `;
    const { code } = obfuscate(src, {});

    const api = load<{
      bump: () => number;
      read: () => number;
      set: (v: number) => void;
    }>(code, "{ bump, read: () => counter, set: (v) => { counter = v; } }");

    expect(api.bump()).toBe(1);
    expect(api.bump()).toBe(2);
    expect(api.read()).toBe(2);

    api.set(41);
    expect(api.bump()).toBe(42);
  });

  it("写入 const 抛 TypeError，且宿主值不变", () => {
    const src = `
      const FACTOR = 3;
      /* @virtualize */
      function setFactor(v) { FACTOR = v; }
    `;
    const { code } = obfuscate(src, {});
    const api = load<{ setFactor: (v: number) => void; read: () => number }>(
      code,
      "{ setFactor, read: () => FACTOR }",
    );

    expect(() => api.setFactor(5)).toThrow(TypeError);
    expect(api.read()).toBe(3);
  });

  it("import 绑定用 accessor 桥接，不再是取值快照", () => {
    const src = `
      import { helper } from "./h.js";
      /* @virtualize */
      function f(x) { return helper(x) + 1; }
    `;
    const { code } = obfuscate(src, { format: "module" });

    expect(code).toContain("function () { return helper; }");
    expect(code).not.toContain('__bv_globals["helper"] = helper');
  });

  it("typeof 未声明名仍返回 undefined，不抛错", () => {
    const src = `
      /* @virtualize */
      function t() { return typeof notDeclared_xyz; }
    `;
    const { code, diagnostics } = obfuscate(src, {});
    expect(diagnostics.some((d) => d.code === "BYV106")).toBe(false);

    const { t } = load<{ t: () => string }>(code, "{ t }");
    expect(t()).toBe("undefined");
  });

  it("内置全局不触发任何宿主绑定诊断", () => {
    const src = `
      /* @virtualize */
      function f(x) { return Math.max(x, 1); }
    `;
    const { diagnostics } = obfuscate(src, {});
    expect(
      diagnostics.some((d) => d.code === "BYV106" || d.code === "BYV107"),
    ).toBe(false);
  });

  it("外层函数参数：默认拒绝并给出 BYV108", () => {
    const src = `
      function outer(k) {
        /* @virtualize */
        function inner(x) { return x + k; }
        return inner;
      }
    `;
    expect(() => obfuscate(src, {})).toThrow(/外层函数作用域内的绑定/);
  });

  it('外层局部绑定 + fallback: "native"：只退出该目标', () => {
    const src = `
      function outer(k) {
        /* @virtualize */
        function inner(x) { return x + k; }
        return inner;
      }
    `;
    const { code, diagnostics } = obfuscate(src, { fallback: "native" });

    expect(diagnostics.some((d) => d.code === "BYV101")).toBe(true);
    expect(code).toContain("return x + k;");

    const { outer } = load<{ outer: (k: number) => (x: number) => number }>(
      code,
      "{ outer }",
    );
    expect(outer(2)(3)).toBe(5);
  });

  it("全部目标被拒绝时只报 BYV101，不重复 BYV102", () => {
    const src = `
      function outer(k) {
        /* @virtualize */
        function inner(x) { return x + k; }
        return inner;
      }
    `;
    const { diagnostics } = obfuscate(src, { fallback: "native" });
    expect(diagnostics.map((d) => d.code)).toEqual(["BYV101"]);
  });

  it("宿主 var 提升（隔一层块）也拒绝", () => {
    const src = `
      function outer() {
        if (true) { var hidden = 7; }
        /* @virtualize */
        function inner() { return hidden; }
        return inner;
      }
    `;
    expect(() => obfuscate(src, {})).toThrow(/外层函数作用域内的绑定/);
  });

  it("外层块级 let 也拒绝", () => {
    const src = `
      function outer() {
        {
          let scoped = 1;
          /* @virtualize */
          function inner() { return scoped; }
          return inner;
        }
      }
    `;
    expect(() => obfuscate(src, {})).toThrow(/外层函数作用域内的绑定/);
  });

  it("兄弟函数里的同名声明不算宿主绑定", () => {
    const src = `
      globalThis.sharedThing = 5;
      function other() { const sharedThing = 1; return sharedThing; }
      /* @virtualize */
      function read() { return sharedThing; }
    `;
    const { code, diagnostics } = obfuscate(src, {});

    expect(diagnostics.some((d) => d.code === "BYV108")).toBe(false);
    const { read } = load<{ read: () => number }>(code, "{ read }");
    expect(read()).toBe(5);
  });

  it('hostBindings: "off" 回到旧行为：只警告，不拒绝', () => {
    const src = `
      function outer(k) {
        /* @virtualize */
        function inner(x) { return x + k; }
        return inner;
      }
    `;
    const { code, diagnostics } = obfuscate(src, { hostBindings: "off" });

    expect(diagnostics.some((d) => d.code === "BYV107")).toBe(true);
    const { outer } = load<{ outer: (k: number) => (x: number) => number }>(
      code,
      "{ outer }",
    );
    expect(() => outer(2)(3)).toThrow(ReferenceError);
  });

  it('hostBindings: "off" 不生成桥接', () => {
    const src = `
      const FACTOR = 3;
      /* @virtualize */
      function mul(x) { return x * FACTOR; }
    `;
    const { code } = obfuscate(src, { hostBindings: "off" });
    expect(code).not.toContain("__bv_globals");
  });

  it("用户声明 __bv_globals / __bv_opts / __bv_bridge 时自动改名", () => {
    const src = `
      const __bv_globals = "user-globals";
      const __bv_opts = "user-opts";
      const __bv_bridge = "user-bridge";
      const K = 3;
      /* @virtualize */
      function f() { return K; }
    `;
    const { code } = obfuscate(src, {});

    expect(code).toContain("var __bv_globals1 = Object.create(globalThis);");
    expect(code).toContain("var __bv_opts1={globals:__bv_globals1};");
    expect(code).toContain("function __bv_bridge1(g, key, read, write)");

    const api = load<{
      f: () => number;
      readGlobals: () => string;
      readOpts: () => string;
    }>(
      code,
      "{ f, readGlobals: () => __bv_globals, readOpts: () => __bv_opts }",
    );

    expect(api.f()).toBe(3);
    expect(api.readGlobals()).toBe("user-globals");
    expect(api.readOpts()).toBe("user-opts");
  });

  it("源码引用但没声明的全局名也参与辅助变量避让", () => {
    // 三个辅助变量名在源码里都是「未声明的引用」，运行时读的是宿主全局。
    const g = globalThis as Record<string, unknown>;
    g.__bv_globals = "host-globals";
    g.__bv_opts = "host-opts";
    g.__bv_bridge = "host-bridge";
    try {
      const src = `
        const K = 3;
        /* @virtualize */
        function f() { return K; }
        /* @virtualize */
        function readGlobals() {
          return [__bv_globals, __bv_opts, __bv_bridge];
        }
      `;
      const { code } = obfuscate(src, {});

      expect(code).toContain("var __bv_globals1 = Object.create(globalThis);");
      expect(code).toContain("var __bv_opts1={globals:__bv_globals1};");
      expect(code).toContain("function __bv_bridge1(g, key, read, write)");

      const api = load<{
        f: () => number;
        readGlobals: () => [unknown, unknown, unknown];
      }>(code, "{ f, readGlobals }");

      expect(api.f()).toBe(3);
      // 产物不能遮蔽这些全局：虚拟化函数读到的仍然是宿主全局的值。
      expect(api.readGlobals()).toEqual([
        "host-globals",
        "host-opts",
        "host-bridge",
      ]);
    } finally {
      delete g.__bv_globals;
      delete g.__bv_opts;
      delete g.__bv_bridge;
    }
  });

  it("delete 未声明的全局名不受命名避让集合影响", () => {
    const g = globalThis as Record<string, unknown>;
    g.__bv_globals = 1;
    try {
      const src = `
        /* @virtualize */
        function del() { return delete __bv_globals; }
      `;
      const { code } = obfuscate(src, { sourceType: "script" });
      const api = load<{ del: () => boolean }>(code, "{ del }");

      expect(api.del()).toBe(true);
      expect("__bv_globals" in globalThis).toBe(false);
    } finally {
      delete g.__bv_globals;
    }
  });

  it("源码只引用全局 createRuntime 时用别名注入，不遮蔽全局", () => {
    // 注入同名 import 会把用户的 `probe` 从宿主全局换成 byteveil 运行时。
    const g = globalThis as Record<string, unknown>;
    g.createRuntime = "host-runtime";
    try {
      const src = `
        const K = 3;
        /* @virtualize */
        function f() { return K; }
        const probe = createRuntime;
      `;
      const { code } = obfuscate(src, {
        format: "module",
        runtime: { mode: "import" },
      });

      expect(code).toContain(
        'import { createRuntime as createRuntime1 } from "byteveil/runtime";',
      );
      expect(code).toContain("var __byteveil=createRuntime1(");
      expect(code).not.toContain("用户需要自行提供 createRuntime");

      // 模拟打包：去掉 import，把导入的工厂当参数传进来。用户引用仍读全局。
      const body = code.replace(/^import[^\n]*\n/m, "");
      const factory = new Function(
        "createRuntime1",
        `${body}\nreturn { f, probe };`,
      );
      const api = factory(createRuntime) as {
        f: () => number;
        probe: unknown;
      };
      expect(api.f()).toBe(3);
      expect(api.probe).toBe("host-runtime");
    } finally {
      delete g.createRuntime;
    }
  });

  it("引用全局 createRuntime 时产物仍可执行", () => {
    const src = `
      const K = 3;
      /* @virtualize */
      function f() { return K; }
      const RuntimeRef = createRuntime;
    `;
    const { code } = obfuscate(src, {});
    const api = load<{ f: () => number; RuntimeRef: unknown }>(
      code,
      "{ f, RuntimeRef }",
    );

    expect(api.f()).toBe(3);
    expect(typeof api.RuntimeRef).toBe("function");
  });

  it("源码引用全局 __byteveil 时运行时实例改名", () => {
    // 运行时实例变量同样在用户模块里声明，必须避开同名的全局引用。
    const g = globalThis as Record<string, unknown>;
    g.__byteveil = "host-runtime";
    try {
      const src = `
        const K = 3;
        /* @virtualize */
        function f() { return K; }
        const ref = __byteveil;
      `;
      const { code } = obfuscate(src, {});

      expect(code).toContain("var __byteveil1=createRuntime(");
      const api = load<{ f: () => number; ref: unknown }>(code, "{ f, ref }");
      expect(api.f()).toBe(3);
      expect(api.ref).toBe("host-runtime");
    } finally {
      delete g.__byteveil;
    }
  });

  it("源码自己声明 createRuntime 时不注入 import 与初始化", () => {
    const src = `
      function createRuntime() { return { run: () => 1 }; }
      const K = 3;
      /* @virtualize */
      function f() { return K; }
    `;
    const { code } = obfuscate(src, {
      format: "module",
      runtime: { mode: "import" },
    });

    expect(code).not.toContain("import { createRuntime }");
    expect(code).toContain("用户需要自行提供 createRuntime");
  });

  it("delete 宿主绑定返回 false，且绑定保留", () => {
    const src = `
      var K = 3;
      /* @virtualize */
      function del() { return delete K; }
    `;
    const { code } = obfuscate(src, { sourceType: "script" });
    const api = load<{ del: () => boolean; read: () => number }>(
      code,
      "{ del, read: () => K }",
    );

    expect(api.del()).toBe(false);
    expect(api.read()).toBe(3);
  });

  it("产物离开声明所在的作用域：读取给出明确的 ReferenceError", () => {
    const src = `
      const __bvMovedK = 3;
      /* @virtualize */
      function mul(x) { return x * __bvMovedK; }
    `;
    const { code } = obfuscate(src, {});
    // 模拟打包器拆 chunk：声明留在原模块，产物只带走桥接与包装器。
    const moved = code.replace("const __bvMovedK = 3;", "");
    const { mul } = load<{ mul: (x: number) => number }>(moved, "{ mul }");

    expect(() => mul(4)).toThrow(/host binding "__bvMovedK" is unreachable/);
    expect(() => mul(4)).toThrow(/module scope/);
  });

  it("产物离开声明所在的作用域：写入不会静默创建全局属性", () => {
    const src = `
      let __bvMovedCounter = 0;
      /* @virtualize */
      function bump() { __bvMovedCounter = __bvMovedCounter + 1; return __bvMovedCounter; }
    `;
    const { code } = obfuscate(src, {});
    const moved = code.replace("let __bvMovedCounter = 0;", "");
    const { bump } = load<{ bump: () => number }>(moved, "{ bump }");

    expect(() => bump()).toThrow(
      /host binding "__bvMovedCounter" is unreachable/,
    );
    expect("__bvMovedCounter" in globalThis).toBe(false);
  });

  it("delete 未声明的名字返回 true", () => {
    const src = `
      /* @virtualize */
      function del() { return delete notDeclared_abc; }
    `;
    const { code } = obfuscate(src, { sourceType: "script" });
    const { del } = load<{ del: () => boolean }>(code, "{ del }");
    expect(del()).toBe(true);
  });

  it("开启混淆时导出绑定的公开名保留、私有名不出现在产物中", () => {
    const src = `
      export const PUBLIC_VALUE = 1;
      const PRIVATE_VALUE = 2;
      /* @virtualize */
      export function sum() { return PUBLIC_VALUE + PRIVATE_VALUE; }
    `;
    const { code } = obfuscate(src, {
      format: "module",
      obfuscation: { constantPoolShuffle: false },
    });

    // 私有绑定完全消失；公开绑定只保留在导出子句里作为对外名字。
    expect(code).not.toContain("PRIVATE_VALUE");
    expect(code).toContain("PUBLIC_VALUE");
    expect(code).toMatch(/export \{[^\n]* as PUBLIC_VALUE[^\n]*\}/);
    expect(code).not.toMatch(/const PUBLIC_VALUE/);
  });

  it("开启混淆时不改内层遮蔽绑定与函数名", () => {
    const src = `
      const VALUE = 3;
      const arrow = () => VALUE;
      function shadow(VALUE) { return VALUE + 1; }
      /* @virtualize */
      function getValue() { return VALUE; }
      /* @virtualize */
      function read(VALUE) { return VALUE + arrow(); }
    `;
    const { code } = obfuscate(src, {
      format: "module",
      obfuscation: { constantPoolShuffle: false },
    });

    // 目标函数引用的顶层 VALUE 消失，但参数 VALUE 属于内层绑定，不能被误改。
    expect(code).not.toMatch(/const VALUE/);
    expect(code).toMatch(/function shadow\(VALUE\)/);
    expect(code).toMatch(/function read\(VALUE\)/);
    const { read, shadow } = load<{
      read: (v: number) => number;
      shadow: (v: number) => number;
    }>(code, "{ read, shadow }");
    expect(read(4)).toBe(7);
    expect(shadow(4)).toBe(5);
  });

  it("只虚拟化部分函数时只重命名目标引用的顶层绑定，无关全局保持原样", () => {
    const src = `
      const UNRELATED = 10;
      const untouchedValue = 20;
      const TARGET_DEP = 5;
      /* @virtualize */
      function target() { return TARGET_DEP; }
      function other() { return UNRELATED + untouchedValue; }
    `;
    const { code } = obfuscate(src, {
      format: "module",
      obfuscation: { constantPoolShuffle: false },
    });

    // 只被非目标函数使用的全局变量和函数体保持原名、原样。
    expect(code).toContain("const UNRELATED = 10;");
    expect(code).toContain("const untouchedValue = 20;");
    expect(code).toContain(
      "function other() { return UNRELATED + untouchedValue; }",
    );
    // 只有目标函数引用的绑定被改为不透明名，并作为桥接键名。
    expect(code).not.toContain("const TARGET_DEP = 5;");
    expect(code).not.toContain("TARGET_DEP");
    expect(code).toMatch(/__bv_bridge\(__bv_globals, "_\$[0-9a-z]+"/);

    const api = load<{ target: () => number; other: () => number }>(
      code,
      "{ target, other }",
    );
    expect(api.target()).toBe(5);
    expect(api.other()).toBe(30);
  });

  it("开启混淆时模块体私有绑定名不出现在产物中", () => {
    const src = `
      const STORAGE_CRYPTO_SCOPE = 3;
      let counter = 1;
      /* @virtualize */
      export function read() { return STORAGE_CRYPTO_SCOPE + counter; }
    `;
    const { code } = obfuscate(src, {
      format: "module",
      moduleBody: true,
      obfuscation: { constantPoolShuffle: false },
    });
    expect(code).not.toContain("STORAGE_CRYPTO_SCOPE");
    expect(code).not.toContain("counter");
  });

  it("delete 全局属性返回 true 并真正删除", () => {
    const src = `
      globalThis.__bvDeleteProbe = 1;
      /* @virtualize */
      function del() { return delete __bvDeleteProbe; }
    `;
    const { code } = obfuscate(src, { sourceType: "script" });
    const { del } = load<{ del: () => boolean }>(code, "{ del }");

    try {
      expect(del()).toBe(true);
      expect("__bvDeleteProbe" in globalThis).toBe(false);
    } finally {
      delete (globalThis as Record<string, unknown>).__bvDeleteProbe;
    }
  });

  it('hostBindings: "error" 遇到宿主绑定引用直接失败', () => {
    const src = `
      const FACTOR = 3;
      /* @virtualize */
      function mul(x) { return x * FACTOR; }
    `;
    expect(() => obfuscate(src, { hostBindings: "error" })).toThrow(
      /宿主作用域绑定/,
    );
  });
});

/**
 * 作用域分析边界表：`hit` 表示目标引用的名字确实在某个外层函数作用域里，
 * `false` 表示同名声明写在目标看不到的作用域（不能误报）。
 *
 * 覆盖 `for` 头部声明、`catch` 参数、块级声明、`switch` 分支穿透、类方法参数、
 * 默认参数里的嵌套函数与类静态块。
 */
const SCOPE_CASES: ReadonlyArray<{
  readonly label: string;
  readonly hit: boolean;
  readonly src: string;
}> = [
  {
    label: "for 头部 let：循环体内的目标引用它",
    hit: true,
    src: `
      function outer() {
        for (let i = 0; i < 3; i++) {
          /* @virtualize */
          function inner() { return i; }
          globalThis.use = inner;
        }
      }
    `,
  },
  {
    label: "for 头部 let：目标在循环外，看不到它",
    hit: false,
    src: `
      function other() {
        for (let i = 0; i < 1; i++) { globalThis.probe = i; }
      }
      /* @virtualize */
      function read() { return i; }
    `,
  },
  {
    label: "for 头部 var：提升到外层函数，循环后仍可见",
    hit: true,
    src: `
      function outer() {
        for (var j = 0; j < 1; j++) {}
        /* @virtualize */
        function inner() { return j; }
        return inner;
      }
    `,
  },
  {
    label: "catch 参数：catch 块内的目标引用它",
    hit: true,
    src: `
      function outer() {
        try { throw 1; } catch (err) {
          /* @virtualize */
          function inner() { return err; }
          globalThis.use = inner;
        }
      }
    `,
  },
  {
    label: "catch 参数：目标在 catch 块外",
    hit: false,
    src: `
      function other() {
        try { throw 1; } catch (err) { globalThis.probe = err; }
      }
      /* @virtualize */
      function read() { return err; }
    `,
  },
  {
    label: "块级 let：声明写在目标之后也算可见",
    hit: true,
    src: `
      function outer() {
        {
          /* @virtualize */
          function inner() { return later; }
          let later = 1;
          globalThis.use = inner;
        }
      }
    `,
  },
  {
    label: "块级 let：目标在块外，看不到它",
    hit: false,
    src: `
      { let hidden = 1; globalThis.probe = hidden; }
      /* @virtualize */
      function read() { return hidden; }
    `,
  },
  {
    label: "块级 var：隔一层块仍提升到外层函数",
    hit: true,
    src: `
      function outer() {
        { var hoisted = 1; }
        /* @virtualize */
        function inner() { return hoisted; }
        return inner;
      }
    `,
  },
  {
    label: "块级 var：写在别的函数里，不外泄",
    hit: false,
    src: `
      function other() { { var local = 1; } return local; }
      /* @virtualize */
      function read() { return local; }
    `,
  },
  {
    label: "switch 分支穿透：后一个 case 看得到前一个 case 的 let",
    hit: true,
    src: `
      function outer(k) {
        switch (k) {
          case 1:
            let v = 1;
            break;
          case 2: {
            /* @virtualize */
            function inner() { return v; }
            globalThis.use = inner;
          }
        }
      }
    `,
  },
  {
    label: "switch：目标在 switch 外，看不到分支里的 let",
    hit: false,
    src: `
      function other(k) {
        switch (k) {
          case 1: { let v = 1; globalThis.probe = v; }
        }
      }
      /* @virtualize */
      function read() { return v; }
    `,
  },
  {
    label: "类方法参数：方法内嵌套的目标引用参数",
    hit: true,
    src: `
      class Box {
        read(p) {
          /* @virtualize */
          function inner() { return p; }
          return inner;
        }
      }
    `,
  },
  {
    label: "类方法参数：方法外的目标看不到它",
    hit: false,
    src: `
      class Box {
        read(p) { globalThis.probe = p; return p; }
      }
      /* @virtualize */
      function read() { return p; }
    `,
  },
  {
    label: "默认参数里的嵌套函数：看得到外层函数的参数",
    hit: true,
    src: `
      function outer(a) {
        function make(b = /* @virtualize */ function deep() { return a + b; }) {
          return b;
        }
        return make;
      }
    `,
  },
  {
    label: "默认参数里的嵌套函数：只看得到自己的参数",
    hit: false,
    src: `
      function outer(a = /* @virtualize */ function deep(c) { return c; }) {
        return a;
      }
    `,
  },
  {
    label: "类静态块 var：块内的目标引用它",
    hit: true,
    src: `
      class Box {
        static {
          var v = 1;
          /* @virtualize */
          function inner() { return v; }
          globalThis.use = inner;
        }
      }
    `,
  },
  {
    label: "类静态块 var：不外泄到外层函数",
    hit: false,
    src: `
      function outer() {
        class Box { static { var v = 1; } }
        /* @virtualize */
        function inner() { return v; }
        return inner;
      }
    `,
  },
];

describe("宿主作用域边界", () => {
  it.each(SCOPE_CASES)("$label", ({ hit, src }) => {
    if (hit) {
      expect(() => obfuscate(src, {})).toThrow(/外层函数作用域内的绑定/);
      return;
    }
    const { diagnostics } = obfuscate(src, {});
    expect(diagnostics.some((d) => d.code === "BYV108")).toBe(false);
  });
});

/** 声明种类、模式与诊断去重的补充场景。 */
describe("宿主绑定：补充场景", () => {
  it("函数与类声明也能按名桥接", () => {
    const src = `
      function helper(x) { return x + 1; }
      class Box { static size() { return 10; } }
      /* @virtualize */
      function run(x) { return helper(x) + Box.size(); }
    `;
    const { code, diagnostics } = obfuscate(src, { format: "module" });

    expect(code).toContain('__bv_bridge(__bv_globals, "helper"');
    expect(code).toContain('__bv_bridge(__bv_globals, "Box"');
    expect(diagnostics.some((d) => d.code === "BYV106")).toBe(true);

    const { run } = load<{ run: (x: number) => number }>(code, "{ run }");
    expect(run(1)).toBe(12);
  });

  it("目标里的同名局部绑定不触发桥接", () => {
    const src = `
      const K = 3;
      /* @virtualize */
      function f(x) { const K = 2; return x * K; }
    `;
    const { code, diagnostics } = obfuscate(src, { format: "module" });

    expect(code).not.toContain('__bv_globals, "K"');
    expect(diagnostics.some((d) => d.code === "BYV106")).toBe(false);

    const { f } = load<{ f: (x: number) => number }>(code, "{ f }");
    expect(f(3)).toBe(6);
  });

  it("聚合模式下多个目标共用同一份桥接", () => {
    const src = `
      const K = 3;
      /* @virtualize */
      function a(x) { return x * K; }
      /* @virtualize */
      function b(x) { return x + K; }
    `;
    const { code } = obfuscate(src, { aggregate: "module" });

    const accessors = code.match(/__bv_bridge\(__bv_globals, "K"/g);
    expect(accessors).toHaveLength(1);

    const api = load<{ a: (x: number) => number; b: (x: number) => number }>(
      code,
      "{ a, b }",
    );
    expect(api.a(2)).toBe(6);
    expect(api.b(2)).toBe(5);
  });

  it("const 初始化前调用：ReferenceError 仍带绑定名", () => {
    const src = `
      /* @virtualize */
      function f() { return __bvTdzK; }
      f();
      const __bvTdzK = 3;
    `;
    const { code } = obfuscate(src, { format: "module" });

    // 目标是 TDZ 而不是桥接失效，错误必须同时保留两者信息。
    expect(() => load(code, "{ f }")).toThrow(/__bvTdzK/);
    expect(() => load(code, "{ f }")).toThrow(/before initialization/);
  });

  it('hostBindings: "off" 下 import 退回取值快照', () => {
    const src = `
      import { helper } from "./h.js";
      /* @virtualize */
      function f(x) { return helper(x); }
    `;
    const { code } = obfuscate(src, {
      format: "module",
      hostBindings: "off",
    });

    expect(code).toContain('__bv_globals["helper"] = helper;');
    expect(code).not.toContain("__bv_bridge");
  });

  it('hostBindings: "error" 且没有宿主引用时正常编译', () => {
    const src = `
      /* @virtualize */
      function f(x) { return x * 2; }
    `;
    const { diagnostics } = obfuscate(src, { hostBindings: "error" });
    expect(diagnostics.map((d) => d.code)).toEqual(["BYV100"]);
  });

  it("内嵌运行时下桥接仍写在运行时之外（同一模块作用域）", () => {
    const src = `
      const K = 3;
      /* @virtualize */
      function f(x) { return x * K; }
    `;
    const { code } = obfuscate(src, {
      format: "module",
      runtime: {
        mode: "inline",
        source: "function createRuntime(){ return { call: () => 0 }; }\n",
      },
    });

    // 桥接代码必须在内嵌运行时外壳之后：被包进外层就会拿不到模块作用域的绑定。
    const runtimeEnd = code.indexOf("return createRuntime;");
    expect(runtimeEnd).toBeGreaterThan(-1);
    expect(
      code.indexOf("var __bv_globals = Object.create(globalThis);"),
    ).toBeGreaterThan(runtimeEnd);
    expect(code).toContain('__bv_bridge(__bv_globals, "K"');
  });

  it("开启混淆时编码桥接键名与回调标识符并保持读写语义", () => {
    const src = `
      const STORAGE_CRYPTO_SCOPE = 3;
      let counter = 1;
      /* @virtualize */
      function read() { return [STORAGE_CRYPTO_SCOPE, counter]; }
      /* @virtualize */
      function bump() { counter += 1; return counter; }
      /* @virtualize */
      function setConst() { STORAGE_CRYPTO_SCOPE = 9; }
    `;
    const { code } = obfuscate(src, {
      format: "module",
      obfuscation: { constantPoolShuffle: false },
    });

    const bridgeLines = code
      .split("\n")
      .filter((line) => line.includes("__bv_bridge(__bv_globals"));
    expect(bridgeLines).toHaveLength(2);
    const bridgeText = bridgeLines.join("\n");
    expect(bridgeText).not.toContain("STORAGE_CRYPTO_SCOPE");
    expect(bridgeText).not.toContain("counter");
    expect(code).not.toContain("function () { return STORAGE_CRYPTO_SCOPE; }");
    expect(code).not.toContain("function () { return counter; }");
    // 原始宿主变量名在整个产物里都不应出现，而不是只做可逆转义。
    expect(code).not.toContain("STORAGE_CRYPTO_SCOPE");
    expect(code).not.toContain("counter");

    const api = load<{
      read: () => [number, number];
      bump: () => number;
      setConst: () => void;
    }>(code, "{ read, bump, setConst }");
    expect(api.read()).toEqual([3, 1]);
    expect(api.bump()).toBe(2);
    expect(api.read()).toEqual([3, 2]);
    expect(() => api.setConst()).toThrow(TypeError);
  });

  it("开启混淆时桥接键名使用短不透明标识符且重复转换稳定", () => {
    const src = `
      const STORAGE_CRYPTO_SCOPE = 3;
      let counter = 1;
      /* @virtualize */
      function read() { return [STORAGE_CRYPTO_SCOPE, counter]; }
      /* @virtualize */
      function bump() { counter += 1; return counter; }
    `;
    const options = {
      format: "module" as const,
      seed: 2026,
      obfuscation: { constantPoolShuffle: false },
    };
    const first = obfuscate(src, options).code;
    // 同一源码、同一 seed 重复转换，键名与整体产物都稳定一致。
    const second = obfuscate(src, options).code;
    expect(first).toBe(second);

    const bridgeLines = first
      .split("\n")
      .filter((line) => line.includes("__bv_bridge(__bv_globals"));
    expect(bridgeLines.length).toBeGreaterThan(0);

    for (const line of bridgeLines) {
      // 桥接行全部是可打印 ASCII，不再出现 \uXXXX 形式的转义与控制字符。
      expect(line).toMatch(/^[\x20-\x7e]+$/);
      expect(line).not.toContain("\\u");
      const key = /__bv_bridge\(__bv_globals, "([^"]+)"/.exec(line)?.[1];
      expect(key).toBeDefined();
      // 已重命名的绑定直接以 `_$xxxx` 作为键名，不再是长十六进制串。
      expect(key).toMatch(/^_\$[0-9a-z]+$/);
      expect(key!.length).toBeLessThanOrEqual(16);
      // 回调直接引用同一个不透明标识符，而不是二次转义的 \u005f...
      const identifier = /return ([_$a-z0-9]+);/.exec(line)?.[1];
      expect(identifier).toBe(key);
    }

    // 换 seed 后键名不同，但仍保持可打印 ASCII 与可执行语义。
    const other = obfuscate(src, { ...options, seed: 2027 }).code;
    expect(other).not.toBe(first);
    const otherKey = /__bv_bridge\(__bv_globals, "([^"]+)"/.exec(other)?.[1];
    const firstKey = /__bv_bridge\(__bv_globals, "([^"]+)"/.exec(
      bridgeLines[0]!,
    )?.[1];
    expect(otherKey).toBeDefined();
    expect(otherKey).not.toBe(firstKey);

    const api = load<{
      read: () => [number, number];
      bump: () => number;
    }>(first, "{ read, bump }");
    expect(api.read()).toEqual([3, 1]);
    expect(api.bump()).toBe(2);
    expect(api.read()).toEqual([3, 2]);
  });

  it("整模块虚拟化时生成的内部绑定同样使用短不透明名，桥接行无 Unicode 转义", () => {
    const src = `
      export const TAX = 0.2;
      let total = 0;
      function add(price) {
        const withTax = price * (1 + TAX);
        total += withTax;
        return withTax;
      }
      const first = add(100);
      export { total };
    `;
    const options = {
      format: "module" as const,
      moduleBody: true,
      seed: 2026,
      obfuscation: { constantPoolShuffle: false },
    };
    const { code } = obfuscate(src, options);
    // 同一 seed 产物稳定。
    expect(obfuscate(src, options).code).toBe(code);

    const bridgeLines = code
      .split("\n")
      .filter((line) => line.startsWith("__bv_bridge("));
    expect(bridgeLines.length).toBeGreaterThan(0);
    for (const line of bridgeLines) {
      expect(line).toMatch(/^[\x20-\x7e]+$/);
      expect(line).not.toContain("\\u");
      const key = /^__bv_bridge\(__bv_globals, "([^"]+)"/.exec(line)?.[1];
      expect(key).toMatch(/^_\$[0-9a-z]+$/);
      const identifier = /return ([_$a-z0-9]+);/.exec(line)?.[1];
      expect(identifier).toBe(key);
    }
    // 生成的内部辅助名也不应退回 `__bv_*` 明文形态。
    expect(code).not.toContain("__bv_init");
    expect(code).not.toContain("__bv_tdz");
    expect(code).not.toContain("__bv_value =");
    expect(code).not.toContain("__bv_module");
    // 所有宿主绑定都是不透明名时键名原样输出，辅助函数里无需附带解码分支。
    expect(code).not.toContain('key[0] === "~"');
  });

  it("开启混淆时非重命名的 ASCII 宿主绑定键名缩短为 2 位十六进制编码", () => {
    const src = `
      function helper() { return 2; }
      /* @virtualize */
      function calc() { return helper() + 1; }
    `;
    const { code } = obfuscate(src, {
      format: "module",
      seed: 2026,
      obfuscation: { constantPoolShuffle: false },
    });
    const bridgeLine = code
      .split("\n")
      .find((line) => line.includes("__bv_bridge(__bv_globals"));
    expect(bridgeLine).toBeDefined();
    expect(bridgeLine).toMatch(/^[\x20-\x7e]+$/);
    expect(bridgeLine).not.toContain("helper");
    const key = /__bv_bridge\(__bv_globals, "([^"]+)"/.exec(bridgeLine!)?.[1];
    expect(key).toMatch(/^~[0-9a-f]+$/);
    // 每个 UTF-16 码元只占 2 位十六进制。
    expect(key!.length).toBe(1 + "helper".length * 2);
    // 解码分支是单层 for + parseInt，不再内嵌手写十六进制累加循环。
    expect(code).toContain('key[0] === "~"');
    expect(code).toContain("parseInt(key.slice(i, i + step), 16)");
    expect(code).not.toContain("var wide");
    let decoded = "";
    for (let i = 1, n = 0; i < key!.length; i += 2, n += 1) {
      decoded += String.fromCharCode(
        parseInt(key!.slice(i, i + 2), 16) ^ ((2026 + n) & 255),
      );
    }
    expect(decoded).toBe("helper");
    expect(load<{ calc: () => number }>(code, "{ calc }").calc()).toBe(3);
  });

  it("开启混淆时非 ASCII 宿主绑定名编码为 ASCII 且仍可调用", () => {
    const src = `
      function 助手() { return 2; }
      /* @virtualize */
      function calc() { return 助手() + 1; }
    `;
    const { code } = obfuscate(src, {
      format: "module",
      seed: 2026,
      obfuscation: { constantPoolShuffle: false },
    });
    const bridgeLine = code
      .split("\n")
      .find((line) => line.includes("__bv_bridge(__bv_globals"));
    expect(bridgeLine).toBeDefined();
    expect(bridgeLine).toMatch(/^[\x20-\x7e]+$/);
    expect(bridgeLine).not.toContain("助手");
    const key = /__bv_bridge\(__bv_globals, "([^"]+)"/.exec(bridgeLine!)?.[1];
    expect(key).toMatch(/^~u[0-9a-f]+$/);
    let decoded = "";
    for (let i = 2, n = 0; i < key!.length; i += 4, n += 1) {
      decoded += String.fromCharCode(
        parseInt(key!.slice(i, i + 4), 16) ^ ((2026 + n) & 255),
      );
    }
    expect(decoded).toBe("助手");
    expect(load<{ calc: () => number }>(code, "{ calc }").calc()).toBe(3);
  });

  it("开启混淆时桥接仍保留 TDZ 检查", () => {
    const src = `
      /* @virtualize */
      function f() { return __bvTdzEncoded; }
      f();
      const __bvTdzEncoded = 3;
    `;
    const { code } = obfuscate(src, {
      format: "module",
      obfuscation: { constantPoolShuffle: false },
    });
    const bridgeLine = code
      .split("\n")
      .find((line) => line.includes("__bv_bridge(__bv_globals"));
    expect(bridgeLine).toBeDefined();
    expect(bridgeLine).not.toContain("__bvTdzEncoded");
    expect(code).not.toContain("__bvTdzEncoded");
    expect(() => load(code, "{ f }")).toThrow(/before initialization/);
    let caught: unknown;
    try {
      load(code, "{ f }");
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).not.toContain("__bvTdzEncoded");
  });

  it("开启混淆时桥接失效错误消息不泄露绑定名", () => {
    const src = `
      const SECRET_BINDING = 3;
      /* @virtualize */
      function useSecret() { return SECRET_BINDING; }
    `;
    const { code } = obfuscate(src, {
      format: "module",
      obfuscation: { constantPoolShuffle: false },
    });
    expect(code).not.toContain("SECRET_BINDING");
    // 声明已被改名为不透明标识符，按声明形状移除它来模拟产物被搬离声明作用域。
    const moved = code.replace(/const [$\w]+ = 3;\n?/, "");
    expect(moved).not.toContain("SECRET_BINDING");

    const { useSecret } = load<{ useSecret: () => number }>(
      moved,
      "{ useSecret }",
    );
    let caught: unknown;
    try {
      useSecret();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReferenceError);
    expect((caught as Error).message).toMatch(/unreachable/);
    expect((caught as Error).message).not.toContain("SECRET_BINDING");
  });

  it("BYV107 同一个名字只报一次", () => {
    const src = `
      function other() { let missing = 1; return missing; }
      /* @virtualize */
      function a() { return missing; }
      /* @virtualize */
      function b() { return missing + 1; }
    `;
    const { diagnostics } = obfuscate(src, { hostBindings: "off" });
    const warnings = diagnostics.filter((d) => d.code === "BYV107");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain('"missing"');
  });

  it("桥接模板在不同 seed 下把编码键名还原为原名", () => {
    const names = ["alpha", "Beta", "助手", "𠀀x", "_$abc"];
    for (const seed of [2026, 12345, 0x5b5b5b5b, -7, 1.5]) {
      const tpl = buildHostBridge("G", names, "B", undefined, seed);
      const keys: string[] = [];
      const fakeObject = {
        create: (proto: object) => Object.create(proto),
        defineProperty: (o: object, k: PropertyKey, d: PropertyDescriptor) => {
          keys.push(String(k));
          return Object.defineProperty(o, k, d);
        },
      };
      const fn = new Function("Object", ...names, `${tpl}\nreturn G;`) as (
        obj: typeof fakeObject,
        ...values: unknown[]
      ) => Record<string, unknown>;
      const g = fn(fakeObject, 1, 2, 3, 4, 5);
      expect(keys).toEqual(names);
      expect(g["alpha"]).toBe(1);
      expect(g["Beta"]).toBe(2);
      expect(g["助手"]).toBe(3);
      expect(g["𠀀x"]).toBe(4);
      expect(g["_$abc"]).toBe(5);
      expect(tpl).not.toContain("var wide");
    }
  });

  it("键名全是不透明名时省略解码分支，seed 为 0 时保留明文", () => {
    const opaque = buildHostBridge(
      "G",
      ["_$abc", "_$xyz"],
      "B",
      undefined,
      2026,
    );
    expect(opaque).not.toContain('key[0] === "~"');
    expect(opaque).not.toContain("parseInt");
    const plain = buildHostBridge("G", ["alpha"], "B", undefined, 0);
    expect(plain).not.toContain('key[0] === "~"');
    expect(plain).toContain('"alpha"');
  });
});
