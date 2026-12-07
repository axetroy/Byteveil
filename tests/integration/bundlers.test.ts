import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import { nodeResolve } from "@rollup/plugin-node-resolve";
import { rollup } from "rollup";
import { build as viteBuild } from "vite";
import webpack, { type Stats } from "webpack";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ByteveilWebpackPlugin, byteveilPlugin } from "@byteveil/plugin";

/** 同时覆盖核心算术与控制流、可选迭代器特性。 */
const SOURCE = `/* @virtualize */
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

const tmpRoot = join(import.meta.dirname, "..", ".tmp");
let workDir: string;

beforeAll(async () => {
  await mkdir(tmpRoot, { recursive: true });
  workDir = await mkdtemp(join(tmpRoot, "bundlers-"));
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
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

    const stats = await new Promise<Stats>((resolve, reject) => {
      webpack(
        {
          mode: "development",
          target: "node",
          devtool: false,
          // Webpack 5.113 默认读取 tsconfig paths；集成测试需要解析真实发布产物。
          resolve: { tsconfig: false },
          entry,
          output: { path: outDir, filename: "bundle.cjs", clean: true },
          optimization: { minimize: false },
          plugins: [new ByteveilWebpackPlugin({ seed: SEED })],
        },
        (error, result) => {
          if (error) reject(error);
          else if (!result) reject(new Error("webpack produced no stats"));
          else resolve(result);
        },
      );
    });

    if (stats.hasErrors()) {
      throw new Error(stats.toString({ all: false, errors: true }));
    }

    await expectVirtualized(join(outDir, "bundle.cjs"));
  });
});
