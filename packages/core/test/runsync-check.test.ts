import { execFileSync } from "node:child_process";
import { describe, it } from "vitest";

describe("runSync codegen", () => {
  it("stays in sync with run", () => {
    execFileSync(process.execPath, ["scripts/check-runsync.mjs"], {
      cwd: process.cwd(),
      stdio: "inherit",
    });
  });
});
