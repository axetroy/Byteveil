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
      emitRuntimeImport: true,
      runtimeSpecifier: runtimeEntry,
    });
    const out = join(dir, "out.mjs");
    await writeFile(out, code);

    const stdout = execFileSync(process.execPath, [out], { encoding: "utf8" });
    expect(stdout.trim()).toBe("11");
  });
});
