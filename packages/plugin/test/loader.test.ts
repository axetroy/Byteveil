import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

const TRANSFORM_DIST = new URL("../dist/transform.js", import.meta.url);
const LOADER = new URL("../loader.cjs", import.meta.url);

/** `loader.cjs` 是 CJS 包装，内部动态 import 构建产物 `dist/transform.js`。 */
const loader = require("../loader.cjs") as {
  call: (context: unknown, source: string) => void;
};

beforeAll(() => {
  // 只跑本包测试、没走仓库级 globalSetup 时，产物可能还没构建；
  // 直接给出可执行的提示，而不是让用例报 ERR_MODULE_NOT_FOUND。
  if (!existsSync(TRANSFORM_DIST)) {
    throw new Error(
      `missing ${fileURLToPath(TRANSFORM_DIST)}; run \`pnpm --filter @byteveil/plugin build\` first`,
    );
  }
  expect(existsSync(LOADER)).toBe(true);
});

interface LoaderResult {
  readonly code: string;
  readonly map: unknown;
  readonly cacheable: unknown[];
  readonly warnings: Error[];
}

/** 以最小 webpack loader 上下文执行 loader，收集缓存声明、警告与回调参数。 */
function runLoader(
  source: string,
  options: Record<string, unknown> = {},
): Promise<LoaderResult> {
  return new Promise<LoaderResult>((resolve, reject) => {
    const cacheable: unknown[] = [];
    const warnings: Error[] = [];

    loader.call(
      {
        cacheable: (value: unknown) => cacheable.push(value),
        getOptions: () => options,
        emitWarning: (warning: Error) => warnings.push(warning),
        resourcePath: "/src/loader.js",
        async: () => (error: Error | null, code: string, map: unknown) => {
          if (error) reject(error);
          else resolve({ code, map, cacheable, warnings });
        },
      },
      source,
    );
  });
}

const PLAIN = "export function add(a, b) { return a + b; }";
const ANNOTATED =
  "/* @virtualize */ export function f(a) { return a + 1; }\n" +
  "export function g(b) { return b * 2; }\n";

describe("Webpack loader", () => {
  it("包入口可通过 require 加载", () => {
    const pkg = require("@byteveil/plugin") as {
      byteveilPlugin?: unknown;
      ByteveilWebpackPlugin?: unknown;
    };
    expect(typeof pkg.byteveilPlugin).toBe("function");
    expect(typeof pkg.ByteveilWebpackPlugin).toBe("function");
  });

  it("声明自身结果可缓存", async () => {
    const result = await runLoader(PLAIN);
    expect(result.cacheable).toEqual([true]);
  });

  it("未标注的模块原样透传", async () => {
    const result = await runLoader(PLAIN);
    expect(result.code).toBe(PLAIN);
    expect(result.map).toBeNull();
    expect(result.warnings).toHaveLength(0);
  });

  it("显式 include 命中时无需注释也整文件虚拟化", async () => {
    const result = await runLoader(PLAIN, { include: [/\.js$/] });
    expect(result.code).toContain("function __bv_module");
    expect(result.code).not.toContain("return a + b;");
  });

  it("带文件级指令时整文件虚拟化", async () => {
    const source =
      "/* @virtualize-file */\n" +
      "export function f(a) { return a + 1; }\n" +
      "export function g(b) { return b * 2; }\n";
    const result = await runLoader(source);
    expect(result.code).toContain("function __bv_module");
    expect(result.code).not.toContain("return a + 1;");
  });

  it("只改写被标注的函数", async () => {
    const result = await runLoader(ANNOTATED);
    expect(result.code).toContain("createRuntime");
    expect(result.code).toContain("export function g(b) { return b * 2; }");
    expect(result.code).not.toContain("return a + 1;");
  });

  it("把诊断转成 emitWarning", async () => {
    // eval 被拒绝虚拟化，fallback native 时产生 BYV103 警告
    const result = await runLoader(
      "/* @virtualize */ function f(s) { return eval(s); }",
      { fallback: "native" },
    );
    expect(result.code).toContain("function f");
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.some((w) => String(w.message).includes("BYV"))).toBe(
      true,
    );
  });

  it("编译失败时把错误交给 webpack 回调", async () => {
    const source = "/* @virtualize */ function f(o) { with (o) { return 1; } }";
    await expect(runLoader(source)).rejects.toThrow(/\/src\/loader\.js/);
  });
});
