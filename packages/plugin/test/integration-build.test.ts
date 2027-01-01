import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { nodeResolve } from "@rollup/plugin-node-resolve";
import { rspack } from "@rspack/core";
import vuePlugin from "@vitejs/plugin-vue";
import { build as esbuildBuild, transformSync } from "esbuild";
import { rolldown } from "rolldown";
import { rollup } from "rollup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build as viteBuild, type PluginOption } from "vite";
import webpack from "webpack";
import { compileScript, parse } from "vue/compiler-sfc";

import { PRODUCT_MARKER, RUNTIME_MARKER } from "byteveil";

import {
  ByteveilRspackPlugin,
  ByteveilWebpackPlugin,
  byteveilEsbuildPlugin,
  byteveilPlugin,
} from "../src/index.js";

/** 字节码容器的魔数 `BVBC` + 版本号经 base64 编码后的稳定前缀。 */
const BYTECODE_PREFIX = /"QlZCQx8/;

/**
 * 真实打包器集成测试：用 Vite / Rollup / Webpack 各自的 JS API 构建同一份
 * 标注源码，检查产物结构，再在独立 Node 进程中执行原生源码与打包产物做差分比较。
 *
 * 临时目录放在仓库的 tests/.tmp（已 gitignore），这样产物里的
 * `import { createRuntime } from "byteveil/runtime"` 能按 workspace 解析。
 */
const TMP_ROOT = join(import.meta.dirname, "..", "..", "..", "tests", ".tmp");

/** 覆盖普通异常、try/finally、for-of、私有字段、宿主绑定桥接、async 与生成器。 */
const SOURCE = `export function nativeAdd(a, b) {
  return a + b;
}

/* @virtualize */
export function run(input, log) {
  let total = 0;
  try {
    log.push("try");
    if (input.throw) throw new Error("boom");
    for (const x of input.items) total += x;
  } catch (e) {
    log.push("catch:" + e.message);
    total = -1;
  } finally {
    log.push("finally");
  }
  class Box {
    #value;
    constructor(v) { this.#value = v; }
    get value() { return this.#value; }
  }
  return { total, box: new Box(total).value, add: nativeAdd(total, 2) };
}

/* @virtualize */
export async function runAsync(shouldThrow, log) {
  try {
    log.push("async-try");
    await Promise.resolve();
    if (shouldThrow) throw new RangeError("async-boom");
    return "ok";
  } catch (e) {
    log.push("async-catch:" + e.name);
    return "caught";
  } finally {
    log.push("async-finally");
  }
}

/* @virtualize */
export function* gen(log) {
  try {
    log.push("gen-try");
    yield 1;
    yield 2;
  } finally {
    log.push("gen-finally");
  }
}
`;

/** TypeScript 用例源码，供 Vite 与 esbuild 两条真实构建链路复用。 */
const TS_SOURCE = `interface Input {
  items: number[];
  boom?: boolean;
}

export function nativeAdd(a: number, b: number): number {
  return a + b;
}

export function run(input: Input, log: string[]): { total: number; add: number } {
  let total = 0;
  try {
    log.push("try");
    if (input.boom) throw new Error("boom");
    for (const x of input.items) total += x;
  } catch (e) {
    log.push("catch:" + (e as Error).message);
    total = -1;
  } finally {
    log.push("finally");
  }
  return { total, add: nativeAdd(total, 2) };
}
`;

/** 由驱动脚本统一调用 native 与打包产物，输出 JSON 供差分比较。 */
const DRIVER = `import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const target = process.argv[2];
const mod = target.endsWith(".cjs")
  ? createRequire(import.meta.url)(target)
  : await import(pathToFileURL(target).href);

const results = [];
for (const input of [
  { throw: false, items: [1, 2, 3] },
  { throw: true, items: [] },
]) {
  const log = [];
  results.push({ kind: "run", value: mod.run(input, log), log });
}
{
  const log = [];
  results.push({ kind: "async-ok", value: await mod.runAsync(false, log), log });
}
{
  const log = [];
  results.push({ kind: "async-throw", value: await mod.runAsync(true, log), log });
}
{
  const log = [];
  const it = mod.gen(log);
  results.push({
    kind: "gen",
    value: [it.next(), it.next(), it.return("done")],
    log,
  });
}
process.stdout.write(JSON.stringify(results));
`;

/** 框架变体用例的驱动：按类型调用导出的函数并输出 JSON。 */
const VARIANT_DRIVER = `import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const [target, kind] = process.argv.slice(2);
const mod = target.endsWith(".cjs")
  ? createRequire(import.meta.url)(target)
  : await import(pathToFileURL(target).href);

let result;
if (kind === "ts") {
  const okLog = [];
  const errLog = [];
  result = [
    { value: mod.run({ items: [1, 2, 3], boom: false }, okLog), log: okLog },
    { value: mod.run({ items: [], boom: true }, errLog), log: errLog },
  ];
} else if (kind === "jsx") {
  result = mod.render(["a", "b"]);
} else if (kind === "vue") {
  const log = [];
  result = { value: mod.compute([1, 2, 3, 4], log), log };
}
process.stdout.write(JSON.stringify(result));
`;

let dir: string;
let srcPath: string;
let driverPath: string;
let variantDriverPath: string;
let nativeOutput: string;

/** 在独立 Node 进程执行驱动脚本，避免不同打包产物的模块缓存互相干扰。 */
function run(target: string): string {
  return execFileSync(process.execPath, [driverPath, target], {
    encoding: "utf8",
  });
}

function runVariant(target: string, kind: "ts" | "jsx" | "vue"): string {
  return execFileSync(process.execPath, [variantDriverPath, target, kind], {
    encoding: "utf8",
  });
}

/** 用 Vite 库模式做一次真实构建，返回产物路径。 */
async function viteLib(options: {
  entry: string;
  outDir: string;
  fileName: string;
  plugins: PluginOption[];
  esbuild?: Record<string, unknown>;
  external?: string[];
}): Promise<string> {
  // Vite 8 的类型定义已移除顶层 esbuild 字段，但转译管线仍读取它；用中间对象避开 excess property 检查。
  const config: Record<string, unknown> = {
    root: dir,
    configFile: false,
    logLevel: "silent",
    ...(options.esbuild ? { esbuild: options.esbuild } : {}),
    plugins: options.plugins,
    build: {
      outDir: options.outDir,
      emptyOutDir: true,
      minify: false,
      lib: {
        entry: options.entry,
        formats: ["es"],
        fileName: () => options.fileName,
      },
      rollupOptions: { external: options.external ?? ["byteveil/runtime"] },
    },
  };
  await viteBuild(config as Parameters<typeof viteBuild>[0]);
  return join(dir, options.outDir, options.fileName);
}

beforeAll(async () => {
  await mkdir(TMP_ROOT, { recursive: true });
  dir = await mkdtemp(join(TMP_ROOT, "plugin-build-"));
  srcPath = join(dir, "src.js");
  driverPath = join(dir, "driver.mjs");
  variantDriverPath = join(dir, "variant-driver.mjs");
  await writeFile(srcPath, SOURCE, "utf8");
  await writeFile(driverPath, DRIVER, "utf8");
  await writeFile(variantDriverPath, VARIANT_DRIVER, "utf8");
  nativeOutput = run(srcPath);
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("@byteveil/plugin 真实构建集成", () => {
  it("Rollup：产物含字节码与运行时导入，执行结果与原生一致", async () => {
    const outPath = join(dir, "rollup-out.mjs");
    const bundle = await rollup({
      input: srcPath,
      external: ["byteveil/runtime"],
      plugins: [nodeResolve(), byteveilPlugin({ seed: 2026 })],
      logLevel: "silent",
    });
    try {
      await bundle.write({ file: outPath, format: "es" });
    } finally {
      await bundle.close();
    }

    const code = await readFile(outPath, "utf8");
    // 用布尔断言避免失败时把整份打包产物刷进日志。
    expect(code.includes(PRODUCT_MARKER), "Rollup 产物含 Byteveil 标记").toBe(
      true,
    );
    expect(/from ["']byteveil\/runtime["']/.test(code), "运行时导入").toBe(
      true,
    );
    expect(BYTECODE_PREFIX.test(code), "字节码载荷").toBe(true);
    expect(code.includes('log.push("try")'), "函数体已虚拟化").toBe(false);
    expect(run(outPath)).toBe(nativeOutput);
  }, 60_000);

  it("Vite：产物含字节码与运行时导入，执行结果与原生一致", async () => {
    await viteBuild({
      root: dir,
      configFile: false,
      logLevel: "silent",
      plugins: [byteveilPlugin({ seed: 2026 })],
      build: {
        outDir: "dist-vite",
        emptyOutDir: true,
        minify: false,
        lib: {
          entry: srcPath,
          formats: ["es"],
          fileName: () => "vite-out.mjs",
        },
        rollupOptions: { external: ["byteveil/runtime"] },
      },
    });

    const outPath = join(dir, "dist-vite", "vite-out.mjs");
    const code = await readFile(outPath, "utf8");
    // Vite 的转译会剥掉非 legal 注释，因此以字节码载荷与运行时导入为锚点。
    expect(code.includes('from "byteveil/runtime"'), "运行时导入").toBe(true);
    expect(BYTECODE_PREFIX.test(code), "字节码载荷").toBe(true);
    expect(code.includes('log.push("try")'), "函数体已虚拟化").toBe(false);
    expect(run(outPath)).toBe(nativeOutput);
  }, 60_000);

  it("Vite include 命中时整文件虚拟化，执行结果与原生一致", async () => {
    await viteBuild({
      root: dir,
      configFile: false,
      logLevel: "silent",
      plugins: [byteveilPlugin({ seed: 2026, include: [/\.js$/] })],
      build: {
        outDir: "dist-vite-whole",
        emptyOutDir: true,
        minify: false,
        lib: {
          entry: srcPath,
          formats: ["es"],
          fileName: () => "whole.mjs",
        },
        rollupOptions: { external: ["byteveil/runtime"] },
      },
    });

    const outPath = join(dir, "dist-vite-whole", "whole.mjs");
    const code = await readFile(outPath, "utf8");
    // Vite 8 / Rolldown 可能重命名 __bv_module，因此以「连未标注函数也被虚拟化」判定整文件生效。
    expect(code.includes("function nativeAdd"), "未标注函数也已虚拟化").toBe(
      false,
    );
    expect(BYTECODE_PREFIX.test(code), "字节码载荷").toBe(true);
    expect(run(outPath)).toBe(nativeOutput);
  }, 60_000);

  it("Webpack：运行时被打包进产物，执行结果与原生一致", async () => {
    const outDir = join(dir, "dist-webpack");
    await new Promise<void>((resolve, reject) => {
      webpack(
        {
          mode: "development",
          devtool: false,
          target: "node",
          // webpack 5.113 默认开启 TS 解析，会把产物里的 `.js` 反查回 workspace 的
          // `.ts` 源码（strip-only 模式无法解析参数属性）。关闭它以按发布产物消费。
          experiments: { typescript: false },
          entry: srcPath,
          output: {
            path: outDir,
            filename: "webpack-out.cjs",
            library: { type: "commonjs2" },
          },
          plugins: [new ByteveilWebpackPlugin({ seed: 2026 })],
          infrastructureLogging: { level: "error" },
        },
        (err, stats) => {
          if (err) return reject(err);
          if (stats?.hasErrors()) {
            return reject(
              new Error(stats.toString({ all: false, errors: true })),
            );
          }
          resolve();
        },
      );
    });

    const outPath = join(outDir, "webpack-out.cjs");
    const code = await readFile(outPath, "utf8");
    // Webpack 会剥掉 node_modules 里的非 legal 注释，但运行时实现会完整打包进产物。
    expect(code.includes(PRODUCT_MARKER), "产物标记").toBe(true);
    expect(code.includes("function createRuntime("), "运行时已打包").toBe(true);
    expect(code.includes(RUNTIME_MARKER), "运行时入口标记").toBe(false);
    expect(BYTECODE_PREFIX.test(code), "字节码载荷").toBe(true);
    expect(code.includes('log.push("try")'), "函数体已虚拟化").toBe(false);
    expect(run(outPath)).toBe(nativeOutput);
  }, 120_000);

  it("TypeScript（.ts）：Vite 转译后整文件虚拟化，执行结果与原生一致", async () => {
    // Vite 的 esbuild 转译会剥掉 `/* @virtualize */` 注释，因此用 include 走整文件虚拟化。
    const tsPath = join(dir, "calc.ts");
    const nativePath = join(dir, "calc.native.mjs");
    await writeFile(tsPath, TS_SOURCE, "utf8");
    await writeFile(
      nativePath,
      transformSync(TS_SOURCE, {
        loader: "ts",
        format: "esm",
        target: "es2022",
      }).code,
      "utf8",
    );

    const outPath = await viteLib({
      entry: tsPath,
      outDir: "dist-ts",
      fileName: "calc.mjs",
      plugins: [byteveilPlugin({ seed: 2026, include: [/\.ts$/] })],
    });
    const code = await readFile(outPath, "utf8");
    expect(code.includes('from "byteveil/runtime"'), "运行时导入").toBe(true);
    expect(BYTECODE_PREFIX.test(code), "字节码载荷").toBe(true);
    expect(code.includes('log.push("try")'), "函数体已虚拟化").toBe(false);
    expect(runVariant(outPath, "ts")).toBe(runVariant(nativePath, "ts"));
  }, 60_000);

  it("JSX（.jsx）：Vite 转译后整文件虚拟化，执行结果与原生一致", async () => {
    const jsxSource = `function h(tag, props, ...children) {
  return { tag, props, children };
}

export function render(items) {
  return <ul class="list">{items.map((x) => <li>{x.toUpperCase()}</li>)}</ul>;
}
`;
    const jsxPath = join(dir, "render.jsx");
    const nativePath = join(dir, "render.native.mjs");
    await writeFile(jsxPath, jsxSource, "utf8");
    await writeFile(
      nativePath,
      transformSync(jsxSource, {
        loader: "jsx",
        format: "esm",
        jsx: "transform",
        jsxFactory: "h",
      }).code,
      "utf8",
    );

    const outPath = await viteLib({
      entry: jsxPath,
      outDir: "dist-jsx",
      fileName: "render.mjs",
      esbuild: { jsx: "transform", jsxFactory: "h", jsxDev: false },
      plugins: [byteveilPlugin({ seed: 2026, include: [/\.jsx$/] })],
    });
    const code = await readFile(outPath, "utf8");
    expect(code.includes('from "byteveil/runtime"'), "运行时导入").toBe(true);
    expect(BYTECODE_PREFIX.test(code), "字节码载荷").toBe(true);
    expect(code.includes("x.toUpperCase()"), "函数体已虚拟化").toBe(false);
    expect(runVariant(outPath, "jsx")).toBe(runVariant(nativePath, "jsx"));
  }, 60_000);

  it("Vue SFC（.vue）：@vitejs/plugin-vue 与 Byteveil 串联构建，执行结果与原生一致", async () => {
    const vueSource = `<script>
/* @virtualize */
export function compute(input, log) {
  let total = 0;
  try {
    log.push("try");
    for (const x of input) total += x;
  } finally {
    log.push("finally");
  }
  return total;
}
</script>

<template>
  <p>{{ compute([1, 2, 3], []) }}</p>
</template>
`;
    const vuePath = join(dir, "Widget.vue");
    const nativePath = join(dir, "Widget.native.mjs");
    const { descriptor } = parse(vueSource, { filename: vuePath });
    await writeFile(vuePath, vueSource, "utf8");
    await writeFile(
      nativePath,
      compileScript(descriptor, { id: "widget" }).content,
      "utf8",
    );

    const outPath = await viteLib({
      entry: vuePath,
      outDir: "dist-vue",
      fileName: "widget.mjs",
      external: ["byteveil/runtime", "vue"],
      plugins: [
        vuePlugin() as PluginOption,
        // Vue SFC 编译后保留 `@virtualize` 注释，可以只虚拟化 <script> 里的目标函数，
        // 避免整文件模式为 Vue 模板的 import 生成赋值桥接。
        byteveilPlugin({
          seed: 2026,
          include: [/\.vue$/],
          includeMode: "annotated",
        }),
      ],
    });
    const code = await readFile(outPath, "utf8");
    expect(code.includes('from "byteveil/runtime"'), "运行时导入").toBe(true);
    expect(code.includes("createElementBlock"), "Vue 模板已编译").toBe(true);
    expect(BYTECODE_PREFIX.test(code), "字节码载荷").toBe(true);
    expect(code.includes('log.push("try")'), "函数体已虚拟化").toBe(false);
    expect(runVariant(outPath, "vue")).toBe(runVariant(nativePath, "vue"));
  }, 60_000);

  it("Rolldown：产物含字节码与运行时导入，执行结果与原生一致", async () => {
    const outPath = join(dir, "rolldown-out.mjs");
    const bundle = await rolldown({
      input: srcPath,
      external: ["byteveil/runtime"],
      plugins: [byteveilPlugin({ seed: 2026 })],
      logLevel: "silent",
    });
    try {
      await bundle.write({ file: outPath, format: "es" });
    } finally {
      await bundle.close();
    }

    const code = await readFile(outPath, "utf8");
    // Rolldown 会剥掉非 legal 注释，以字节码载荷与运行时导入为锚点。
    expect(/from ["']byteveil\/runtime["']/.test(code), "运行时导入").toBe(
      true,
    );
    expect(BYTECODE_PREFIX.test(code), "字节码载荷").toBe(true);
    expect(code.includes('log.push("try")'), "函数体已虚拟化").toBe(false);
    expect(run(outPath)).toBe(nativeOutput);
  }, 60_000);

  it("Rspack：运行时被打包进产物，执行结果与原生一致", async () => {
    const outDir = join(dir, "dist-rspack");
    await new Promise<void>((resolve, reject) => {
      rspack(
        {
          mode: "development",
          devtool: false,
          target: "node",
          entry: srcPath,
          output: {
            path: outDir,
            filename: "rspack-out.cjs",
            library: { type: "commonjs2" },
          },
          plugins: [new ByteveilRspackPlugin({ seed: 2026 })],
          infrastructureLogging: { level: "error" },
        },
        (err, stats) => {
          if (err) return reject(err);
          if (stats?.hasErrors()) {
            return reject(
              new Error(stats.toString({ all: false, errors: true })),
            );
          }
          resolve();
        },
      );
    });

    const outPath = join(outDir, "rspack-out.cjs");
    const code = await readFile(outPath, "utf8");
    expect(code.includes(PRODUCT_MARKER), "产物标记").toBe(true);
    expect(code.includes("function createRuntime("), "运行时已打包").toBe(true);
    expect(BYTECODE_PREFIX.test(code), "字节码载荷").toBe(true);
    expect(code.includes('log.push("try")'), "函数体已虚拟化").toBe(false);
    expect(run(outPath)).toBe(nativeOutput);
  }, 120_000);

  it("esbuild（.js）：产物含字节码与运行时导入，执行结果与原生一致", async () => {
    const outPath = join(dir, "esbuild-out.mjs");
    await esbuildBuild({
      entryPoints: [srcPath],
      bundle: true,
      format: "esm",
      target: "es2022",
      outfile: outPath,
      external: ["byteveil/runtime"],
      logLevel: "silent",
      plugins: [byteveilEsbuildPlugin({ seed: 2026, include: [/\.js$/] })],
    });

    const code = await readFile(outPath, "utf8");
    expect(code.includes('from "byteveil/runtime"'), "运行时导入").toBe(true);
    expect(BYTECODE_PREFIX.test(code), "字节码载荷").toBe(true);
    expect(code.includes('log.push("try")'), "函数体已虚拟化").toBe(false);
    expect(run(outPath)).toBe(nativeOutput);
  }, 60_000);

  it("esbuild（.ts）：onLoad 内先转译 TS 再虚拟化，执行结果与原生一致", async () => {
    const tsPath = join(dir, "esbuild-calc.ts");
    const nativePath = join(dir, "esbuild-calc.native.mjs");
    const outPath = join(dir, "esbuild-calc.mjs");
    await writeFile(tsPath, TS_SOURCE, "utf8");
    await writeFile(
      nativePath,
      transformSync(TS_SOURCE, {
        loader: "ts",
        format: "esm",
        target: "es2022",
      }).code,
      "utf8",
    );

    await esbuildBuild({
      entryPoints: [tsPath],
      bundle: true,
      format: "esm",
      target: "es2022",
      outfile: outPath,
      external: ["byteveil/runtime"],
      logLevel: "silent",
      plugins: [byteveilEsbuildPlugin({ seed: 2026, include: [/\.ts$/] })],
    });

    const code = await readFile(outPath, "utf8");
    expect(code.includes('from "byteveil/runtime"'), "运行时导入").toBe(true);
    expect(BYTECODE_PREFIX.test(code), "字节码载荷").toBe(true);
    expect(code.includes('log.push("try")'), "函数体已虚拟化").toBe(false);
    expect(runVariant(outPath, "ts")).toBe(runVariant(nativePath, "ts"));
  }, 60_000);
});
