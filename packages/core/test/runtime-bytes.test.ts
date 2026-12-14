import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  AcornParserAdapter,
  collectFunctions,
  compileFunctionNode,
  createRuntime,
  decode,
  inlineRuntimeRange,
  obfuscate,
  PRODUCT_MARKER,
  serialize,
} from "@byteveil/core";

/** 编译源码中指定名字的函数为字节码。 */
function compileToBytes(source: string, name: string): Uint8Array {
  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: "script",
    ecmaVersion: "latest",
  });
  const fn = collectFunctions(ast).find(
    (f) => f.id && (f.id as { name?: string }).name === name,
  );
  if (!fn) throw new Error(`function ${name} not found`);
  const { module } = compileFunctionNode(fn, 0);
  return serialize(module);
}

/** 在全新 Node 进程中执行产物，返回 stdout。 */
function runInNode(code: string): string {
  const dir = mkdtempSync(join(tmpdir(), "byteveil-runtime-"));
  const file = join(dir, "out.mjs");
  writeFileSync(file, code);
  return execFileSync(process.execPath, [file], { encoding: "utf8" }).trim();
}

/** 指向本包 dist 的运行时入口（供 runtime: import 测试解析）。 */
const runtimeEntry = pathToFileURL(
  join(import.meta.dirname, "..", "dist", "runtime-entry.js"),
).href;

describe("可导入运行时", () => {
  it("obfuscate 默认不内嵌运行时，产物引用 createRuntime", () => {
    const { code } = obfuscate(
      `/* @virtualize */ function run(){ return 6 * 7; }\nconsole.log(run());`,
    );
    expect(code).toContain("createRuntime(");
    expect(code).toContain('createRuntime("');
    expect(code).not.toContain("new Uint8Array([");
    expect(code).not.toContain("function byteveilRuntimeFactory");
    // 未注入 import：需要由使用方 / 插件提供 createRuntime。
    expect(code).not.toMatch(/import\b[^\n]*createRuntime/);
  });

  it("runtime: import 写入 import 并可运行", () => {
    const { code } = obfuscate(
      `/* @virtualize */ function run(){ return 3 * 3; }\nexport const v = run();\nconsole.log(v);`,
      {
        format: "module",
        sourceType: "module",
        runtime: { mode: "import", specifier: runtimeEntry },
      },
    );
    expect(code).toMatch(/import\s*\{\s*createRuntime\s*\}/);
    expect(runInNode(code)).toBe("9");
  });

  it("createRuntime 直接用字节码执行", () => {
    const bytes = compileToBytes("function run(a){ return a + 1; }", "run");
    expect(bytes).toBeInstanceOf(Uint8Array);
    const rt = createRuntime(bytes);
    expect(rt.call(0, [41], undefined)).toBe(42);
  });

  it("Opcode 随机化种子写入容器并可往返执行", () => {
    const withSeed = {
      ...compileModule("function run(){ return 11; }"),
      seed: 987654,
    };
    const bytes = serialize(withSeed);
    const decoded = decode(bytes);
    expect(decoded.seed).toBe(987654);
    const rt = createRuntime(bytes);
    expect(rt.call(0, [], undefined)).toBe(11);
  });

  it("obfuscate 可用外部字节码（functionId 指定入口）", () => {
    const bytes = compileToBytes("function run(){ return 9; }", "run");
    const { code } = obfuscate(
      `function run(){ return 9; }\nconsole.log(run());`,
      { bytecode: bytes, functionId: 0 },
    );
    expect(code).toContain("createRuntime(");
    expect(code).toContain('createRuntime("');
  });

  it("createRuntime 直接接受 base64 字节码", () => {
    const bytes = compileToBytes("function run(a){ return a * 2; }", "run");
    const base64 = Buffer.from(bytes).toString("base64");
    const rt = createRuntime(base64);
    expect(rt.call(0, [21], undefined)).toBe(42);
  });
});

describe("产物标记", () => {
  it("改写过的产物以标记开头", () => {
    const { code } = obfuscate(
      `/* @virtualize */ function f(a){ return a + 1; }`,
    );
    expect(code.startsWith(PRODUCT_MARKER)).toBe(true);
  });

  it("没有候选函数时原样返回，不带标记", () => {
    const src = "const a = 1;\nconsole.log(a);\n";
    const { code } = obfuscate(src);
    expect(code).toBe(src);
    expect(code).not.toContain(PRODUCT_MARKER);
  });
});

describe("内联运行时 (runtime: inline)", () => {
  const source = `/* @virtualize */ function run(){ return 6 * 7; }\nconsole.log(run());`;

  it("未提供运行时源码时抛错", () => {
    // 类型上必填；这条守住 JS 调用方漏传时仍有明确错误。
    const options = { runtime: { mode: "inline" } } as never;
    expect(() => obfuscate(source, options)).toThrow(/runtime source/);
  });

  it("运行时源码带 export 时直接报错，不在消费端做文本手术", () => {
    expect(() =>
      obfuscate(source, {
        runtime: { mode: "inline", source: "export const x = 1;\n" },
      }),
    ).toThrow(/without import\/export statements/);
  });

  it("字符串里的 export 字样不会被误判", () => {
    const runtimeSource = `function createRuntime(){ return { call: () => "export const x" }; }\n`;
    expect(() =>
      obfuscate(source, {
        runtime: { mode: "inline", source: runtimeSource },
      }),
    ).not.toThrow();
  });

  it("前置运行时源码，不再写入外部 import，createRuntime 由产物自身定义", () => {
    const runtimeSource = `function createRuntime(bytes) {
      return { call: () => 42 };
    }`;
    const { code } = obfuscate(source, {
      runtime: { mode: "inline", source: runtimeSource },
    });
    expect(code).toContain("__bv_createRuntime");
    expect(code).toContain("__bv_createRuntime(");
    expect(code).not.toMatch(/import\b[^\n]*createRuntime/);
  });

  it("产物自包含，可在不安装 byteveil 的 Node 进程中独立运行", () => {
    const root = join(import.meta.dirname, "..", "..", "..");
    const inlineRuntimePath = join(
      root,
      "docs/.vitepress/theme/components/runtime-inline.js",
    );
    // 内嵌运行时是文档站构建产物，不入库；缺失时就地生成，保证干净检出可测。
    if (!existsSync(inlineRuntimePath)) {
      execFileSync(process.execPath, ["scripts/bundle-runtime.mjs"], {
        cwd: root,
        stdio: "ignore",
      });
    }
    const runtimeSource = readFileSync(inlineRuntimePath, "utf8");
    const { code } = obfuscate(source, {
      format: "iife",
      runtime: { mode: "inline", source: runtimeSource },
    });
    expect(code).not.toMatch(/import\b[^\n]*createRuntime/);
    const out = runInNode(code);
    expect(out).toContain("42");
  });

  /**
   * 展示层（文档站 Playground）要折叠这段机器代码，靠 `inlineRuntimeRange()`
   * 定位。形状只有产者知道，所以边界常量与定位函数都放在 `bundle.ts`，两边共用；
   * 这几条用例把「产出的形状」和「定位结果」钉在一起。
   */
  describe("inlineRuntimeRange", () => {
    const runtimeSource = `function createRuntime() {\n  return { call: () => 1 };\n}`;

    it("定位到内嵌运行时段，且不含后面的业务代码", () => {
      const { code } = obfuscate(source, {
        runtime: { mode: "inline", source: runtimeSource },
      });
      const range = inlineRuntimeRange(code);
      expect(range).not.toBeNull();
      const segment = code.slice(range!.start, range!.end);
      expect(segment.startsWith("var __bv_createRuntime=(function(){")).toBe(
        true,
      );
      expect(segment.endsWith("})();")).toBe(true);
      expect(segment).toContain("function createRuntime()");
      // 区间之后只剩调用点与业务代码。
      expect(code.slice(range!.end)).toContain("__bv_createRuntime(");
      expect(code.slice(range!.end)).toContain("__byteveil.call");
    });

    it("运行时变量名避让同名全局引用后仍能定位", () => {
      // 源码只引用（未声明）全局 __bv_createRuntime，产物不能遮蔽它。
      const src = `
        /* @virtualize */
        function run(x) { return x + 1; }
        const ref = __bv_createRuntime;
      `;
      const { code } = obfuscate(src, {
        runtime: { mode: "inline", source: runtimeSource },
      });

      expect(code).toContain("var __bv_createRuntime1=(function(){");
      expect(code).toContain("const ref = __bv_createRuntime;");

      const range = inlineRuntimeRange(code);
      expect(range).not.toBeNull();
      const segment = code.slice(range!.start, range!.end);
      expect(segment.startsWith("var __bv_createRuntime1=(function(){")).toBe(
        true,
      );
      expect(segment).toContain("function createRuntime()");
    });

    it("未内嵌运行时返回 null", () => {
      const { code } = obfuscate(source);
      expect(inlineRuntimeRange(code)).toBeNull();
    });

    it("折叠（替换区间）后产物结构与原文一致", () => {
      const { code } = obfuscate(source, {
        runtime: { mode: "inline", source: runtimeSource },
      });
      const range = inlineRuntimeRange(code)!;
      const folded = `${code.slice(0, range.start)}var __bv_createRuntime = 0;${code.slice(range.end)}`;
      // 替换后已无包装边界（说明区间覆盖完整），业务代码原样保留。
      expect(inlineRuntimeRange(folded)).toBeNull();
      expect(folded).toContain("__byteveil.call");
      expect(folded.length).toBeLessThan(code.length);
    });
  });
});

/** 编译源码为模块（用于手动设置种子）。 */
function compileModule(source: string) {
  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: "script",
    ecmaVersion: "latest",
  });
  const fn = collectFunctions(ast)[0]!;
  return compileFunctionNode(fn, 0).module;
}
