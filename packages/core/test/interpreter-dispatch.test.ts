import { execFileSync } from "node:child_process";
import { describe, it } from "vitest";

describe("interpreter dispatch", () => {
  it("keeps inline switch and OP_HANDLERS disjoint", () => {
    execFileSync(process.execPath, ["scripts/check-dispatch.mjs"], {
      cwd: process.cwd(),
      stdio: "inherit",
    });
  });
});
