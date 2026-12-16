import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { obfuscate } from "@byteveil/core";

const runtimeEntry = pathToFileURL(
  join(
    import.meta.dirname,
    "..",
    "..",
    "packages",
    "core",
    "dist",
    "runtime-entry.js",
  ),
).href;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "byteveil-esm-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("ESM 集成：import + 虚拟化", () => {
  it("在真实 Node ESM 中运行混淆后的模块", async () => {
    await writeFile(
      join(dir, "helper.mjs"),
      "export function helper(x) { return x * 2; }\n",
    );
    const main = `import { helper } from "./helper.mjs";
/* @virtualize */
function f(x) { return helper(x) + 1; }
console.log(f(5));`;
    await writeFile(join(dir, "main.mjs"), main);

    const { code } = obfuscate(main, {
      sourceType: "module",
      format: "module",
      runtime: { mode: "import", specifier: runtimeEntry },
    });
    const out = join(dir, "out.mjs");
    await writeFile(out, code);

    const stdout = execFileSync(process.execPath, [out], { encoding: "utf8" });
    expect(stdout.trim()).toBe("11");
  });

  it("模块体虚拟化的导出顺序、默认导出与活绑定与原生一致", async () => {
    const source = `export const order = [];
order.push("start");
export function first() { return "first"; }
order.push(first());
export let counter = 0;
export function bump() { counter += 1; return counter; }
export default function main() { return order.join(","); }
`;
    const runner = `import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(process.argv[2]).href);
const before = mod.counter;
const bumped = mod.bump();
console.log(JSON.stringify({
  order: mod.order,
  first: mod.first(),
  before,
  bumped,
  after: mod.counter,
  main: mod.default(),
}));
`;
    const runnerFile = join(dir, "runner.mjs");
    const nativeFile = join(dir, "native.mjs");
    const virtualFile = join(dir, "virtual.mjs");
    await writeFile(runnerFile, runner);
    await writeFile(nativeFile, source);

    const { code } = obfuscate(source, {
      sourceType: "module",
      format: "module",
      moduleBody: true,
      runtime: { mode: "import", specifier: runtimeEntry },
    });
    await writeFile(virtualFile, code);

    const native = execFileSync(process.execPath, [runnerFile, nativeFile], {
      encoding: "utf8",
    });
    const virtual = execFileSync(process.execPath, [runnerFile, virtualFile], {
      encoding: "utf8",
    });
    expect(virtual).toBe(native);
    expect(JSON.parse(virtual)).toEqual({
      order: ["start", "first"],
      first: "first",
      before: 0,
      bumped: 1,
      after: 1,
      main: "start,first",
    });
  });
});
