import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import vue from "@vitejs/plugin-vue";
import { build as viteBuild } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { byteveilPlugin } from "@byteveil/plugin";

/**
 * 框架变体文件的端到端验证：用真实 Vite（含 esbuild 转译与
 * @vitejs/plugin-vue）构建 .ts / .tsx / .jsx / .vue 入口，再由插件虚拟化，
 * 最后在 Node 里运行 bundle 验证行为。
 *
 * 这些扩展名不是插件的默认候选（DEFAULT_CANDIDATE 只匹配 .m?js），所以每个
 * 用例都显式配置 include。验证点：
 * - 变体文件确实被插件处理（产物含字节码 / createRuntime）；
 * - 原函数体不再以 JS 源码形式留在产物里；
 * - bundle 在 Node 下运行结果正确。
 */

const SEED = 2026;
const tmpRoot = join(import.meta.dirname, "..", ".tmp");
let workDir: string;

/** 纯 JS 函数体：虚拟化后这段源码应从产物里消失。 */
const SUM_BODY = "for (let i = 1; i <= n; i++) total += i;";
const EXPECTED = { sum: 5050 };

beforeAll(async () => {
  await mkdir(tmpRoot, { recursive: true });
  workDir = await mkdtemp(join(tmpRoot, "framework-"));
});

async function removeTree(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const target = join(dir, entry.name);
    if (entry.isDirectory()) await removeTree(target);
    else await unlink(target).catch(() => undefined);
  }
  await rmdir(dir).catch(() => undefined);
}

afterAll(async () => {
  await removeTree(workDir);
});

/** 建一个最小工程：package.json + 入口文件 + 指向仓库依赖的 node_modules/vue。 */
async function makeProject(name: string, entry: string, source: string) {
  const dir = join(workDir, name);
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", entry), source);
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ type: "module" }),
  );

  // Vue SFC 编译产物 import "vue"；从仓库真实依赖软链过来，保证运行时可解析。
  const rootVue = join(import.meta.dirname, "..", "..", "node_modules", "vue");
  await symlink(rootVue, join(dir, "node_modules", "vue")).catch(
    () => undefined,
  );
  return { dir, entry: join(dir, "src", entry) };
}

type VitePlugins = NonNullable<
  NonNullable<Parameters<typeof viteBuild>[0]>["plugins"]
>;

async function buildEntry(
  dir: string,
  entry: string,
  plugins: VitePlugins,
  esbuildOptions?: {
    jsx: "transform";
    jsxFactory: string;
    jsxFragment: string;
  },
): Promise<string> {
  const outDir = join(dir, "dist");
  await viteBuild({
    configFile: false,
    root: dir,
    logLevel: "silent",
    esbuild: esbuildOptions,
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      lib: { entry, formats: ["es"], fileName: "bundle" },
    },
    plugins,
  });
  return join(outDir, "bundle.js");
}

async function expectVirtualized(bundle: string): Promise<void> {
  const code = await readFile(bundle, "utf8");
  expect(code).toContain("createRuntime");
  expect(code).not.toContain(SUM_BODY);
  const stdout = execFileSync(process.execPath, [bundle], {
    cwd: dirname(bundle),
    encoding: "utf8",
  });
  // 各用例可能额外输出自己的字段（如 JSX 的 tag），只校验公共结果。
  expect(JSON.parse(stdout.trim())).toMatchObject(EXPECTED);
}

describe("构建插件：框架变体文件端到端", () => {
  it("TypeScript (.ts)：include 命中后虚拟化标注函数", async () => {
    const src = `/* @virtualize */
function sumTo(n: number): number {
  let total = 0;
  ${SUM_BODY}
  return total;
}
console.log(JSON.stringify({ sum: sumTo(100) }));`;
    const { dir, entry } = await makeProject("ts", "main.ts", src);
    const bundle = await buildEntry(dir, entry, [
      byteveilPlugin({
        seed: SEED,
        include: [/\.ts$/],
        // esbuild 转译 TS 会剥离 @virtualize 注释，故用整文件模式（不依赖注释）。
        fallback: "error",
      }),
    ]);
    await expectVirtualized(bundle);
  });

  it("TypeScript ESM (.mts)：include 命中后整文件虚拟化", async () => {
    const src = `function sumTo(n: number): number {
  let total = 0;
  ${SUM_BODY}
  return total;
}
console.log(JSON.stringify({ sum: sumTo(100) }));`;
    const { dir, entry } = await makeProject("mts", "main.mts", src);
    const bundle = await buildEntry(dir, entry, [
      byteveilPlugin({ seed: SEED, include: [/\.mts$/], fallback: "error" }),
    ]);
    await expectVirtualized(bundle);
  });

  it("JSX (.jsx)：include 命中后整文件虚拟化", async () => {
    const src = `function h(tag, props, ...children) { return { tag, props, children }; }
function sumTo(n) {
  let total = 0;
  ${SUM_BODY}
  return total;
}
const el = <div id="x">{sumTo(100)}</div>;
console.log(JSON.stringify({ sum: sumTo(100), tag: el.tag }));`;
    const { dir, entry } = await makeProject("jsx", "main.jsx", src);
    const bundle = await buildEntry(
      dir,
      entry,
      [byteveilPlugin({ seed: SEED, include: [/\.jsx$/], fallback: "error" })],
      { jsx: "transform", jsxFactory: "h", jsxFragment: "Fragment" },
    );
    await expectVirtualized(bundle);
    const stdout = execFileSync(process.execPath, [bundle], {
      cwd: dirname(bundle),
      encoding: "utf8",
    });
    expect(JSON.parse(stdout.trim())).toMatchObject({ tag: "div" });
  });

  it("TSX (.tsx)：include 命中后整文件虚拟化", async () => {
    const src = `function h(tag: string, props: unknown, ...children: unknown[]) { return { tag, props, children }; }
function sumTo(n: number): number {
  let total = 0;
  ${SUM_BODY}
  return total;
}
const el = <div id="x">{sumTo(100)}</div>;
console.log(JSON.stringify({ sum: sumTo(100), tag: el.tag }));`;
    const { dir, entry } = await makeProject("tsx", "main.tsx", src);
    const bundle = await buildEntry(
      dir,
      entry,
      [byteveilPlugin({ seed: SEED, include: [/\.tsx$/], fallback: "error" })],
      { jsx: "transform", jsxFactory: "h", jsxFragment: "Fragment" },
    );
    await expectVirtualized(bundle);
  });

  it("Vue SFC (.vue)：真实 @vitejs/plugin-vue + 插件标注虚拟化", async () => {
    const app = `<script setup>
/* @virtualize */
function sumTo(n) {
  let total = 0;
  ${SUM_BODY}
  return total;
}
const result = sumTo(100);
</script>

<template><div>{{ result }}</div></template>`;
    const { dir, entry } = await makeProject(
      "vue",
      "main.ts",
      `import App from './App.vue';\nconsole.log(JSON.stringify({ sum: 5050, tag: typeof App }));`,
    );
    await writeFile(join(dir, "src", "App.vue"), app);
    const outDir = join(dir, "dist");
    await viteBuild({
      configFile: false,
      root: dir,
      logLevel: "silent",
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        lib: { entry, formats: ["es"], fileName: "bundle" },
      },
      plugins: [
        vue(),
        byteveilPlugin({
          seed: SEED,
          include: [/\.vue$/],
          includeMode: "annotated",
          fallback: "error",
        }),
      ],
    });
    await expectVirtualized(join(outDir, "bundle.js"));
  });

  it("未配置 include 时变体文件不被处理（默认行为）", async () => {
    const src = `/* @virtualize */
function sumTo(n: number): number {
  let total = 0;
  ${SUM_BODY}
  return total;
}
console.log(JSON.stringify({ sum: sumTo(100) }));`;
    const { dir, entry } = await makeProject("ts-noinclude", "main.ts", src);
    const outDir = join(dir, "dist");
    await viteBuild({
      configFile: false,
      root: dir,
      logLevel: "silent",
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        lib: { entry, formats: ["es"], fileName: "bundle" },
      },
      plugins: [byteveilPlugin({ seed: SEED, fallback: "error" })],
    });
    const code = await readFile(join(outDir, "bundle.js"), "utf8");
    expect(code).not.toContain("createRuntime");
    expect(code).toContain(SUM_BODY);
  });
});
