import { describe, expect, it } from "vitest";

import { findVirtualizationCandidates, obfuscate } from "@byteveil/core";

const SAMPLE = `
/* @virtualize */
function add(a, b) {
  return a + b;
}

/* @virtualize */
function unsupported(a = 1) {
  return a;
}

function untouched() {
  return 42;
}
`;

describe("findVirtualizationCandidates", () => {
  const report = findVirtualizationCandidates(SAMPLE);

  it("discovers all functions in source order", () => {
    expect(report.functions.map((f) => f.name)).toEqual([
      "add",
      "unsupported",
      "untouched",
    ]);
  });

  it("marks the eligible @virtualize function", () => {
    const add = report.functions.find((f) => f.name === "add");
    expect(add?.directive).toBe("virtualize");
    expect(add?.eligible).toBe(true);
  });

  it("rejects an ineligible @virtualize function with a diagnostic", () => {
    const unsupported = report.functions.find((f) => f.name === "unsupported");
    expect(unsupported?.eligible).toBe(false);
    expect(report.diagnostics.some((d) => d.code === "BYV001")).toBe(true);
  });

  it("leaves unannotated functions without a directive", () => {
    const untouched = report.functions.find((f) => f.name === "untouched");
    expect(untouched?.directive).toBeNull();
    expect(untouched?.eligible).toBe(true);
  });
});

describe("obfuscate (M3)", () => {
  it("产物引用运行时并绑定 __byteveil", () => {
    const { code } = obfuscate(
      `/* @virtualize */ function add(a, b) { return a + b; }`,
    );
    expect(code).toContain("createRuntime");
    expect(code).toContain("__byteveil");
  });
});
