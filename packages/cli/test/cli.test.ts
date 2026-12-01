import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createProgram, reportError } from "../src/app.js";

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

  it("reports a parse error on invalid input", async () => {
    const file = join(dir, "broken.js");
    await writeFile(file, "function ( {");

    const { stderr } = await runCli(["list", file]);

    expect(stderr).toContain("error");
  });
});
