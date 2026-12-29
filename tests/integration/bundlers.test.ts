import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import { nodeResolve } from "@rollup/plugin-node-resolve";
import { rollup } from "rollup";
import { build as viteBuild } from "vite";
import webpack, {
  RuntimeModule,
  type Compiler,
  type Configuration,
  type Stats,
} from "webpack";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ByteveilWebpackPlugin, byteveilPlugin } from "@byteveil/plugin";

/** 同时覆盖核心算术与控制流、可选迭代器特性。 */
const SOURCE = `/* @virtualize-file */
/* @virtualize */
function sumTo(n) {
  let total = 0;
  for (let i = 1; i <= n; i++) total += i;
  return total;
}

/* @virtualize */
function spreadSum(values) {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

console.log(JSON.stringify({ sum: sumTo(100), spread: spreadSum([1, 2, 3, 4]) }));
`;

const EXPECTED = { sum: 5050, spread: 10 };
const SEED = 2026;

/** 临时工程必须留在仓库内：打包器要从 monorepo 的 node_modules 解析 `byteveil/runtime/*`。 */
const tmpRoot = join(import.meta.dirname, "..", ".tmp");
let workDir: string;

beforeAll(async () => {
  await mkdir(tmpRoot, { recursive: true });
  workDir = await mkdtemp(join(tmpRoot, "bundlers-"));
});

/**
 * 逐层删除目录树。
 *
 * `rm(recursive: true)` 整目录删除在 Windows 上容易撞上「句柄未释放」，
 * 在把删除重定向到回收站的受限环境里还会整批失败——清理失败不该让用例判错，
 * 所以这里按条目自底向上删，每个文件独立成功或失败。
 */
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

async function makeProject(name: string): Promise<{
  dir: string;
  entry: string;
}> {
  const dir = join(workDir, name);
  await mkdir(join(dir, "src"), { recursive: true });
  const entry = join(dir, "src", "main.js");
  await writeFile(entry, SOURCE);
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ type: "module" }),
  );
  return { dir, entry };
}

async function findBundle(dir: string): Promise<string> {
  const files = await readdir(dir, { recursive: true });
  const bundle = files
    .map((file) => join(dir, file))
    .find((file) => file.endsWith(".mjs") || file.endsWith(".js"));
  if (!bundle) throw new Error(`no bundle emitted in ${dir}`);
  return bundle;
}

function runBundle(file: string): unknown {
  const stdout = execFileSync(process.execPath, [file], {
    cwd: dirname(file),
    encoding: "utf8",
  });
  return JSON.parse(stdout.trim());
}

async function expectVirtualized(file: string): Promise<void> {
  const code = await readFile(file, "utf8");
  expect(code).toContain("createRuntime");
  expect(code).not.toContain("total += i");
  expect(runBundle(file)).toEqual(EXPECTED);
}

/** 以 `development` + `target: node` 跑一次 webpack，出错时抛出完整错误列表。 */
async function runWebpack(config: Configuration): Promise<Stats> {
  const stats = await new Promise<Stats>((resolve, reject) => {
    webpack(config, (error, result) => {
      if (error) reject(error);
      else if (!result) reject(new Error("webpack produced no stats"));
      else resolve(result);
    });
  });

  if (stats.hasErrors()) {
    throw new Error(stats.toString({ all: false, errors: true }));
  }
  return stats;
}

/** 模拟 babel-plugin-react-refresh 注入到模块尾部的 HMR 辅助代码与调用。 */
const REACT_REFRESH_INJECTION = [
  `function $RefreshSig$() { return $ReactRefreshRuntime$.createSignatureFunctionForTransform(); }`,
  `function $RefreshReg$(type, id) { $ReactRefreshRuntime$.register(type, __webpack_module__.id + "_" + id); }`,
  `Promise.resolve().then(function () { $ReactRefreshRuntime$.refresh(__webpack_module__.id, __webpack_module__.hot); });`,
].join("\n");

/** 写入一个注入 react-refresh 代码的 loader，返回其路径。 */
async function writeReactRefreshInjector(dir: string): Promise<string> {
  const injector = join(dir, "react-refresh-loader.cjs");
  await writeFile(
    injector,
    `module.exports = function (source) {
  this.cacheable?.(true);
  return String(source) + ${JSON.stringify(`\n${REACT_REFRESH_INJECTION}\n`)};
};
`,
  );
  return injector;
}

/**
 * 模拟 @pmmmwh/react-refresh-webpack-plugin 的 ReactRefreshRuntimeModule：
 * $ReactRefreshRuntime$ 声明在 webpack bootstrap 外层 IIFE，不在 globalThis 上。
 */
class TestReactRefreshRuntimeModule extends RuntimeModule {
  constructor() {
    super("test react refresh runtime", RuntimeModule.STAGE_ATTACH);
  }
  override generate(): string {
    return `var $ReactRefreshRuntime$ = {
  createSignatureFunctionForTransform: function () { return function () {}; },
  register: function () {},
  refresh: function () { console.log("REFRESH:global=" + typeof globalThis.$ReactRefreshRuntime$); }
};
`;
  }
  // 与 react-refresh-webpack-plugin 一样关闭 RuntimeModule 的独立 IIFE，
  // 让 $ReactRefreshRuntime$ 直接落在 webpack bootstrap 外层作用域中。
  override shouldIsolate(): boolean {
    return false;
  }
}

/** 注册模拟的 react-refresh 运行时插件。 */
const testReactRefreshRuntimePlugin = {
  apply(compiler: Compiler) {
    compiler.hooks.thisCompilation.tap(
      "TestReactRefreshRuntime",
      (compilation) => {
        compilation.hooks.additionalTreeRuntimeRequirements.tap(
          "TestReactRefreshRuntime",
          (chunk) =>
            compilation.addRuntimeModule(
              chunk,
              new TestReactRefreshRuntimeModule(),
            ),
        );
      },
    );
  },
};

describe("构建插件：真实打包器集成", () => {
  it("Vite 构建并运行产物", async () => {
    const { dir, entry } = await makeProject("vite");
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
      plugins: [byteveilPlugin({ seed: SEED })],
    });

    await expectVirtualized(await findBundle(outDir));
  });

  it("Rollup 构建并运行产物", async () => {
    const { dir, entry } = await makeProject("rollup");
    const file = join(dir, "dist", "bundle.mjs");
    await mkdir(dirname(file), { recursive: true });

    const bundle = await rollup({
      input: entry,
      plugins: [byteveilPlugin({ seed: SEED }), nodeResolve()],
    });
    try {
      await bundle.write({ file, format: "es" });
    } finally {
      await bundle.close();
    }

    await expectVirtualized(file);
  });

  it("Webpack 构建并运行产物", async () => {
    const { dir, entry } = await makeProject("webpack");
    const outDir = join(dir, "dist");

    await runWebpack({
      mode: "development",
      target: "node",
      devtool: false,
      // Webpack 5.113 默认读取 tsconfig paths；集成测试需要解析真实发布产物。
      resolve: { tsconfig: false },
      entry,
      output: { path: outDir, filename: "bundle.cjs", clean: true },
      optimization: { minimize: false },
      plugins: [new ByteveilWebpackPlugin({ seed: SEED })],
    });

    await expectVirtualized(join(outDir, "bundle.cjs"));
  });

  it("Webpack：include 命中时无需注释也整文件虚拟化", async () => {
    const dir = join(workDir, "webpack-include");
    await mkdir(join(dir, "src"), { recursive: true });
    const entry = join(dir, "src", "main.js");
    // 没有任何标注：只靠 include 显式选中文件。
    await writeFile(
      entry,
      `function sumTo(n) {
  let total = 0;
  for (let i = 1; i <= n; i++) total += i;
  return total;
}

console.log(JSON.stringify({ sum: sumTo(100) }));
`,
    );
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ type: "module" }),
    );

    const outDir = join(dir, "dist");
    await runWebpack({
      mode: "development",
      target: "node",
      devtool: false,
      resolve: { tsconfig: false },
      entry,
      output: { path: outDir, filename: "bundle.cjs", clean: true },
      optimization: { minimize: false },
      // webpack rule 只做路径预筛，loader 必须同时收到 include 才能知道
      // 文件是被显式选中的，而不是仅有函数标注的默认候选。
      plugins: [
        new ByteveilWebpackPlugin({
          seed: SEED,
          include: [/main\.js$/],
        }),
      ],
    });

    const bundle = join(outDir, "bundle.cjs");
    const code = await readFile(bundle, "utf8");
    // seed 非 0 时整模块虚拟化生成的入口函数也使用不透明名 `_$xxxx`。
    expect(code).toMatch(/function _\$[0-9a-z]+\(\)/);
    expect(code).not.toContain("total += i");
    expect(runBundle(bundle)).toEqual({ sum: 5050 });
  });

  it("Webpack：Byteveil loader 在其他 loader 之后执行", async () => {
    const dir = join(workDir, "webpack-order");
    await mkdir(join(dir, "src"), { recursive: true });
    const entry = join(dir, "src", "main.js");
    // 标注由前置 loader 注入：只有 Byteveil loader 后执行才看得到它。
    await writeFile(
      entry,
      `/* @virtualize-file */
/* NEED_ANNOTATION */
function sumTo(n) {
  let total = 0;
  for (let i = 1; i <= n; i++) total += i;
  return total;
}

console.log(JSON.stringify({ sum: sumTo(100) }));
`,
    );
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ type: "module" }),
    );

    const injector = join(dir, "inject-loader.cjs");
    await writeFile(
      injector,
      `module.exports = function (source) {
  this.cacheable?.(true);
  return String(source).replace("/* NEED_ANNOTATION */", "/* @virtualize */");
};
`,
    );

    const outDir = join(dir, "dist");
    await runWebpack({
      mode: "development",
      target: "node",
      devtool: false,
      resolve: { tsconfig: false },
      entry,
      module: { rules: [{ test: /\.js$/, use: [injector] }] },
      output: { path: outDir, filename: "bundle.cjs", clean: true },
      optimization: { minimize: false },
      plugins: [new ByteveilWebpackPlugin({ seed: SEED })],
    });

    const bundle = join(outDir, "bundle.cjs");
    const code = await readFile(bundle, "utf8");
    // 标注是前置 loader 注入的：只有 Byteveil loader 后执行才会出现虚拟化调用。
    expect(code).toContain("__byteveil.call");
    expect(code).toContain("byteveil/runtime");
    expect(code).not.toContain("total += i");
    expect(runBundle(bundle)).toEqual({ sum: 5050 });
  });

  it.each([
    {
      order: "注入在虚拟化之前",
      enforce: undefined,
      pluginFirst: false,
      bridged: true,
    },
    {
      order: "注入在虚拟化之后",
      enforce: "post" as const,
      pluginFirst: true,
      bridged: false,
    },
  ])(
    "Webpack + react-refresh（$order）：整文件虚拟化与 HMR 代码可共存",
    async ({ enforce, pluginFirst, bridged }) => {
      const dir = join(
        workDir,
        enforce
          ? "webpack-react-refresh-after"
          : "webpack-react-refresh-before",
      );
      await mkdir(join(dir, "src"), { recursive: true });
      const entry = join(dir, "src", "main.js");
      await writeFile(
        entry,
        `/* @virtualize-file */
const cache = { value: null };
function getApi() {
  if (cache.value) return cache.value;
  const api = { ok: true };
  cache.value = api;
  return api;
}
const api = getApi();
export { api };
`,
      );
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ type: "module" }),
      );

      const injector = await writeReactRefreshInjector(dir);
      const outDir = join(dir, "dist");
      const byteveil = new ByteveilWebpackPlugin({ seed: SEED });
      await runWebpack({
        mode: "development",
        target: "node",
        devtool: false,
        resolve: { tsconfig: false },
        entry,
        // Byteveil loader 为 post：普通 loader 在它之前执行；同为 post 时按规则顺序反序执行。
        module: {
          rules: [{ enforce, test: /main\.js$/, use: [injector] }],
        },
        output: { path: outDir, filename: "bundle.cjs", clean: true },
        optimization: { minimize: false },
        plugins: pluginFirst
          ? [testReactRefreshRuntimePlugin, byteveil]
          : [byteveil, testReactRefreshRuntimePlugin],
      });

      const bundle = join(outDir, "bundle.cjs");
      const code = await readFile(bundle, "utf8");
      expect(code).not.toContain("if (cache.value)");
      // 注入在虚拟化之前时，HMR 代码进了字节码（名字被编码进常量池），
      // 需要静态桥接捕获外层运行时变量；注入在虚拟化之后时，HMR 代码保持原生。
      expect(code.includes("$RefreshSig$")).toBe(!bridged);
      expect(code.includes('case "$ReactRefreshRuntime$"')).toBe(bridged);

      const stdout = execFileSync(process.execPath, [bundle], {
        cwd: dirname(bundle),
        encoding: "utf8",
      });
      // 既验证 HMR refresh 回调成功执行，也确认 $ReactRefreshRuntime$ 确实不是全局变量。
      expect(stdout).toContain("REFRESH:global=undefined");
    },
  );
});
