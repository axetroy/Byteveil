import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createProgram, reportError } from "../src/app.js";

const runtimeEntry = pathToFileURL(
  join(import.meta.dirname, "..", "..", "core", "dist", "runtime-entry.js"),
).href;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "byteveil-cli-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function runCli(args: string[]) {
  const stdout = vi
    .spyOn(process.stdout, "write")
    .mockImplementation(() => true);
  const stderr = vi
    .spyOn(process.stderr, "write")
    .mockImplementation(() => true);

  try {
    await createProgram().parseAsync(["node", "byteveil", ...args]);
  } catch (err) {
    reportError(err);
  }

  return {
    stdout: stdout.mock.calls.map((c) => String(c[0])).join(""),
    stderr: stderr.mock.calls.map((c) => String(c[0])).join(""),
  };
}

describe("byteveil CLI", () => {
  it("--version 打印包版本，不读 core 的旧常量", async () => {
    const { stdout } = await runCli(["--version"]);
    const pkg = JSON.parse(
      await readFile(join(import.meta.dirname, "..", "package.json"), "utf8"),
    ) as { version: string };
    expect(stdout.trim()).toBe(pkg.version);
  });

  it("lists function candidates with eligibility", async () => {
    const file = join(dir, "input.js");
    await writeFile(
      file,
      "/* @virtualize */\nfunction add(a, b) { return a + b; }\n",
    );

    const { stdout } = await runCli(["list", file]);

    expect(stdout).toContain("add");
    expect(stdout).toContain("eligible");
    expect(stdout).toContain("@virtualize");
  });

  it("supports --quiet output", async () => {
    const file = join(dir, "input.js");
    await writeFile(file, "function a() {}\nfunction b() {}\n");

    const { stdout } = await runCli(["list", file, "--quiet"]);

    expect(stdout).toBe("a\nb\n");
  });

  it("build 生成引用运行时的产物文件", async () => {
    const input = join(dir, "input.js");
    const out = join(dir, "out.js");
    await writeFile(
      input,
      `/* @virtualize */\nfunction add(a, b) { return a + b; }\nconsole.log(add(2, 3));`,
    );

    await runCli(["build", input, "--out", out]);

    const code = await readFile(out, "utf8");
    expect(code).toContain("createRuntime");
    expect(code).toContain('import { createRuntime } from "byteveil/runtime');
    // 把包内运行时标识符替换为仓库内的实际入口后即可执行。
    const runnable = join(dir, "out.mjs");
    const runnableCode = code.replace(
      /from "byteveil\/runtime[^"]*"/,
      `from ${JSON.stringify(runtimeEntry)}`,
    );
    await writeFile(runnable, runnableCode);
    const stdout = execFileSync(process.execPath, [runnable], {
      encoding: "utf8",
    });
    expect(stdout.trim()).toBe("5");
  });

  it("build --aggregate module 让多个函数共用一份运行时实例", async () => {
    const input = join(dir, "input.js");
    const out = join(dir, "out.js");
    await writeFile(
      input,
      `/* @virtualize */ function a(x){ return x + 1; }\n/* @virtualize */ function b(x){ return x + 2; }\nconsole.log(a(1) + b(2));`,
    );

    await runCli(["build", input, "--out", out, "--aggregate", "module"]);

    const code = await readFile(out, "utf8");
    // 模块聚合只调用一次 createRuntime；默认逐个编译会有两次。
    expect((code.match(/createRuntime\(/g) ?? []).length).toBe(1);
  });

  it("build 默认拒绝引用外层函数作用域绑定的目标", async () => {
    const input = join(dir, "input.js");
    const out = join(dir, "out.js");
    await writeFile(
      input,
      `function outer(k) {\n  /* @virtualize */\n  function inner(x) { return x + k; }\n  return inner;\n}\n`,
    );

    const { stderr } = await runCli(["build", input, "--out", out]);

    expect(stderr).toContain("BYV108");
  });

  it("build --host-bindings off 只警告，照常生成产物", async () => {
    const input = join(dir, "input.js");
    const out = join(dir, "out.js");
    await writeFile(
      input,
      `function outer(k) {\n  /* @virtualize */\n  function inner(x) { return x + k; }\n  return inner;\n}\n`,
    );

    const { stderr } = await runCli([
      "build",
      input,
      "--out",
      out,
      "--host-bindings",
      "off",
    ]);

    expect(stderr).toContain("没有桥接");
    const code = await readFile(out, "utf8");
    expect(code).toContain("__byteveil");
  });

  it("inspect 打印字节码反汇编", async () => {
    const file = join(dir, "input.js");
    await writeFile(file, "function add(a, b) { return a + b; }\n");

    const { stdout } = await runCli(["inspect", file]);

    expect(stdout).toContain("Byteveil 字节码");
    expect(stdout).toContain("add");
  });

  it("reports a parse error on invalid input", async () => {
    const file = join(dir, "broken.js");
    await writeFile(file, "function ( {");

    const { stderr } = await runCli(["list", file]);

    expect(stderr).toContain("error");
  });
});
